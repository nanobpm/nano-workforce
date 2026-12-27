// Unit tests for `fetchPrFiles` token-transport paging (issue #58): the D2 conflict-scan must get
// a COMPLETE file list or a thrown error — never a silently truncated one that under-approximates
// the merge-exclusion graph. Force the token transport and stub `globalThis.fetch`.
import { test } from "node:test";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "#test-assert";
import { BaseBranchMustExistError, fetchPrCommitShas,
  prBaseRewritten,
  prHeadRewritten, cancelPendingAutoMerge, nativeMergeArmed, fetchDraftHold, fetchIsDraft, fetchIsDraftOrThrow, outstandingRequiredChecks, checkConclusions, fetchDefaultBranch, HARD_FAILURE_CONCLUSIONS, resetDefaultBranchCache, checkGateConclusions, hasCopilotWorkStarted, classifyBlockedCause, copilotWorkStartedSince, classifyMergeability, classifyPrLiveness, coalesceTitle, compareCommits, createPullRequest, ensureBaseBranch, ensurePromotionPr, failingCheckNames, allCheckNames, pendingCheckNames, fetchBranchHead, fetchIssueLabels, fetchIssueTitle, fetchPrFiles, fetchPrHead, fetchPrReviews, readGithubJson, isNotAPullRequestError, listOpenIssues, logExcerpt, annotationExcerpt, fetchMergeGroupFailures, fetchTrialMergeAlone, isMergeGroupFailureConclusion, restMergeView, listPrsForHead, markPullRequestReady, resolveReviewThread, THREAD_PROBE_FAILED, updateBranchRef, type GhReview, type Mergeability, type PrState } from "./github.ts";
import { classifyGithubError } from "./githubTransient.ts";
import { DEFAULT_MERGE_PROTOCOL, type MergeProtocol, type RequiredCheck } from "./mergeProtocol.ts";

// A fake `fetch` that serves `pages` of file batches; each page N (1-based) returns `pages[N-1]`
// files (named `f{index}`), setting a `Link: rel="next"` header whenever a later page exists.
function stubFetch(pages: number[]) {
  const total = pages.reduce((a, b) => a + b, 0);
  return (url: string | URL | Request): Promise<Response> => {
    const u = new URL(String(url));
    const page = Number(u.searchParams.get("page") ?? "1");
    const count = pages[page - 1] ?? 0;
    const start = pages.slice(0, page - 1).reduce((a, b) => a + b, 0);
    const body = Array.from({ length: count }, (_, i) => ({ filename: `f${start + i}` }));
    const headers = new Headers();
    if (page < pages.length) {
      headers.set("link", `<https://api.github.com/next?page=${page + 1}>; rel="next"`);
    }
    return Promise.resolve(
      new Response(JSON.stringify(body), { status: 200, headers }),
    );
  };
}

async function withTokenTransport<T>(pages: number[], fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = stubFetch(pages) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

function reviewFetch(pages: GhReview[][], requests: string[]) {
  return (url: string | URL | Request): Promise<Response> => {
    const u = new URL(String(url));
    requests.push(u.toString());
    const page = Number(u.searchParams.get("page") ?? "1");
    const headers = new Headers();
    if (page < pages.length) {
      headers.set(
        "link",
        `<https://api.github.com/repos/o/r/pulls/1/reviews?per_page=100&page=${page + 1}>; rel="next", ` +
          `<https://api.github.com/repos/o/r/pulls/1/reviews?per_page=100&page=${pages.length}>; rel="last"`,
      );
    }
    return Promise.resolve(new Response(JSON.stringify(pages[page - 1] ?? []), { status: 200, headers }));
  };
}

async function withTokenFetch<T>(fetchImpl: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

test("fetchPrReviews: returns the newest review when it is beyond page one", async () => {
  const requests: string[] = [];
  const pages = [
    Array.from({ length: 100 }, (_, i) => ({ id: i + 1, state: "COMMENTED" })),
    [{ id: 101, state: "APPROVED", submitted_at: "2026-09-15T12:00:00Z" }],
  ];
  const reviews = await withTokenFetch(reviewFetch(pages, requests) as typeof fetch, () =>
    fetchPrReviews("o/r", 1, "tok"),
  );
  assertEquals(reviews?.length, 101);
  assertEquals(reviews?.[reviews.length - 1]?.id, 101);
  assertEquals(requests.length, 2, "the final page must be fetched after page one");
});

// ── markPullRequestReady: dual-transport un-draft (issue #967, PR #968 review) ───────────────────
//
// The merge poller's promote-after-validation path un-drafts a *validated* recovered draft PR so the
// merge can land without a human. In headless token mode this runs the GraphQL
// `markPullRequestReadyForReview` mutation (node-id resolved first). These tests stub
// `globalThis.fetch` and pin the token transport.

/** A fetch stub that answers the two GraphQL calls: the node-id query, then the mutation. Records
 *  each request body so the test can assert the mutation carried the resolved node id. */
function markReadyFetch(nodeId: string | null, mutationIsDraft: boolean, requests: string[]) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push(String(init?.body ?? ""));
    const body = String(init?.body ?? "");
    const json = (obj: unknown, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
    if (body.includes("markPullRequestReadyForReview")) {
      return Promise.resolve(
        json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: mutationIsDraft } } } }),
      );
    }
    // node-id lookup
    return Promise.resolve(
      json({ data: { repository: { pullRequest: nodeId === null ? null : { id: nodeId } } } }),
    );
  };
}

test("markPullRequestReady: token mode resolves the node id then marks ready (isDraft=false → true)", async () => {
  const requests: string[] = [];
  const ok = await withTokenFetch(markReadyFetch("PR_node_123", false, requests) as typeof fetch, () =>
    markPullRequestReady("o/r", 7, "tok"),
  );
  assertEquals(ok, true);
  assertEquals(requests.length, 2, "node-id query then the mutation");
  assertStringIncludes(requests[1], "PR_node_123");
});

test("markPullRequestReady: a still-draft mutation result (isDraft=true) is NOT a success", async () => {
  const ok = await withTokenFetch(markReadyFetch("PR_node_123", true, []) as typeof fetch, () =>
    markPullRequestReady("o/r", 7, "tok"),
  );
  assertEquals(ok, false);
});

test("markPullRequestReady: an unresolvable node id is NOT a success (never claims a blind ready)", async () => {
  const ok = await withTokenFetch(markReadyFetch(null, false, []) as typeof fetch, () =>
    markPullRequestReady("o/r", 7, "tok"),
  );
  assertEquals(ok, false);
});

test("markPullRequestReady: no token in token mode → false (idle, never throws)", async () => {
  const ok = await withTokenFetch((() => Promise.resolve(new Response("x", { status: 200 }))) as typeof fetch, () =>
    markPullRequestReady("o/r", 7, ""),
  );
  assertEquals(ok, false);
});

test("markPullRequestReady: a transport failure → false (best-effort, caller escalates)", async () => {
  const failing = (() => Promise.resolve(new Response("boom", { status: 500 }))) as typeof fetch;
  const ok = await withTokenFetch(failing, () => markPullRequestReady("o/r", 7, "tok"));
  assertEquals(ok, false);
});

test("fetchPrFiles: returns the complete list for a sub-cap PR (short final page)", async () => {
  const files = await withTokenTransport([100, 42], () => fetchPrFiles("o/r", 1, "tok"));
  assertEquals(files?.length, 142);
});

test("fetchPrFiles: exactly 500 files with no next page is complete, not truncated", async () => {
  // 5 full pages, but no `rel="next"` on the last → the list is exactly complete at the cap.
  const files = await withTokenTransport([100, 100, 100, 100, 100], () => fetchPrFiles("o/r", 2, "tok"));
  assertEquals(files?.length, 500);
});

test("fetchPrFiles: throws when the cap genuinely truncates (full last page + next)", async () => {
  // 6 pages available but only 5 fetched → the 5th page still advertises `rel="next"`.
  await assertRejects(
    () => withTokenTransport([100, 100, 100, 100, 100, 100], () => fetchPrFiles("o/r", 3, "tok")),
    Error,
    "truncated",
  );
});

// ── fetchPrReviews token-transport paging (issue #799) ──────────────────────────────────────────
// The poller picks the NEWEST review by id, so `fetchPrReviews` must page the FULL (oldest→newest)
// list — reading only the first `per_page=100` page would surface the oldest 100 and miss the
// genuinely newest review on a >100-review convergence loop. The token transport mirrors
// `fetchPrFiles`: it fails CLOSED (throws) when the paging cap genuinely truncates rather than
// returning a partial list the poller would treat as complete.

// A fake `fetch` that serves `pages` of review batches; each page N (1-based) returns `pages[N-1]`
// reviews (with ascending ids), setting `Link: rel="next"` whenever a later page exists.
function stubReviewFetch(pages: number[]) {
  return (url: string | URL | Request): Promise<Response> => {
    const u = new URL(String(url));
    const page = Number(u.searchParams.get("page") ?? "1");
    const count = pages[page - 1] ?? 0;
    const start = pages.slice(0, page - 1).reduce((a, b) => a + b, 0);
    const body = Array.from({ length: count }, (_, i) => ({
      id: start + i + 1,
      state: "COMMENTED",
      submitted_at: "2026-01-01T00:00:00Z",
    }));
    const headers = new Headers();
    if (page < pages.length) {
      headers.set("link", `<https://api.github.com/next?page=${page + 1}>; rel="next"`);
    }
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers }));
  };
}

async function withReviewTransport<T>(pages: number[], fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = stubReviewFetch(pages) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

test("fetchPrReviews: pages the full list beyond the first 100 (newest review is seen)", async () => {
  const reviews = await withReviewTransport([100, 37], () => fetchPrReviews("o/r", 1, "tok"));
  assertEquals(reviews?.length, 137);
  // The genuinely newest review (highest id) is on the SECOND page — it must be present.
  assertEquals(reviews?.[reviews.length - 1]?.id, 137);
});

test("fetchPrReviews: no token → null (idle, not a throw)", async () => {
  const reviews = await withReviewTransport([100], () => fetchPrReviews("o/r", 2, ""));
  assertEquals(reviews, null);
});

test("fetchPrReviews: throws when the cap genuinely truncates (full last page + next)", async () => {
  // MAX_PAGES=20 full pages, and the 20th still advertises `rel="next"` → fail closed.
  const capped = Array.from({ length: 21 }, () => 100);
  await assertRejects(
    () => withReviewTransport(capped, () => fetchPrReviews("o/r", 3, "tok")),
    Error,
    "truncated",
  );
});

// ── ensureBaseBranch (ADR 0003 rule 2) ──────────────────────────────────────
// Force the token transport and stub `globalThis.fetch` so the create-if-missing primitive is
// exercised end-to-end without touching the network: git-ref lookups, default-branch resolution,
// and ref creation are all served from an in-memory repo model that records every create call.
interface FakeRepo {
  repo: string;
  defaultBranch: string;
  branches: Map<string, string>; // branch name → head sha (includes the default branch)
  creates: { ref: string; sha: string }[];
}

function jsonResponse(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function githubFetch(state: FakeRepo) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const method = (init?.method ?? "GET").toUpperCase();
    const path = u.pathname;
    // Repo metadata → default branch (fetchDefaultBranch token mode).
    if (method === "GET" && path === `/repos/${state.repo}`) {
      return Promise.resolve(jsonResponse({ default_branch: state.defaultBranch }));
    }
    // Git ref lookup → head sha or 404.
    const refPrefix = `/repos/${state.repo}/git/ref/heads/`;
    if (method === "GET" && path.startsWith(refPrefix)) {
      const branch = decodeURIComponent(path.slice(refPrefix.length));
      const sha = state.branches.get(branch);
      if (sha === undefined) return Promise.resolve(new Response("Not Found", { status: 404 }));
      return Promise.resolve(jsonResponse({ ref: `refs/heads/${branch}`, object: { sha } }));
    }
    // Create ref.
    if (method === "POST" && path === `/repos/${state.repo}/git/refs`) {
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const body = JSON.parse(String(init?.body ?? "{}")) as { ref?: string; sha?: string };
      const ref = String(body.ref ?? "");
      const sha = String(body.sha ?? "");
      const branch = ref.replace(/^refs\/heads\//, "");
      if (state.branches.has(branch)) {
        return Promise.resolve(jsonResponse({ message: "Reference already exists" }, 422));
      }
      state.creates.push({ ref, sha });
      state.branches.set(branch, sha);
      return Promise.resolve(jsonResponse({ ref }, 201));
    }
    return Promise.resolve(new Response(`unexpected ${method} ${path}`, { status: 500 }));
  };
}

async function withGithub<T>(state: FakeRepo, fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = githubFetch(state) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

test("ensureBaseBranch: existing branch is a no-op (never creates/resets the ref)", async () => {
  const state: FakeRepo = {
    repo: "o/exists",
    defaultBranch: "main",
    branches: new Map([
      ["main", "mainsha"],
      ["epic/already-there", "existingsha"],
    ]),
    creates: [],
  };
  const result = await withGithub(state, () =>
    ensureBaseBranch(state.repo, "epic/already-there", "tok"),
  );
  assertEquals(result, "exists");
  assertEquals(state.creates.length, 0);
  // The ref must be left untouched.
  assertEquals(state.branches.get("epic/already-there"), "existingsha");
});

test("ensureBaseBranch: missing epic/* branch is created off the default branch HEAD", async () => {
  const state: FakeRepo = {
    repo: "o/create-epic",
    defaultBranch: "main",
    branches: new Map([["main", "defaulthead"]]),
    creates: [],
  };
  const result = await withGithub(state, () =>
    ensureBaseBranch(state.repo, "epic/new-feature", "tok"),
  );
  assertEquals(result, "created");
  assertEquals(state.creates, [{ ref: "refs/heads/epic/new-feature", sha: "defaulthead" }]);
});

test("ensureBaseBranch: idempotent — a second call once the branch exists is a no-op", async () => {
  const state: FakeRepo = {
    repo: "o/idempotent",
    defaultBranch: "main",
    branches: new Map([["main", "defaulthead"]]),
    creates: [],
  };
  const first = await withGithub(state, () => ensureBaseBranch(state.repo, "epic/twice", "tok"));
  assertEquals(first, "created");
  assertEquals(state.creates.length, 1);
  // Re-plan / durable head-task re-run: the branch now exists → clean no-op, no second create.
  const second = await withGithub(state, () => ensureBaseBranch(state.repo, "epic/twice", "tok"));
  assertEquals(second, "exists");
  assertEquals(state.creates.length, 1);
});

test(
  'ensureBaseBranch: concurrent create race (GET 404 then POST 422) reports "exists", not "created"',
  async () => {
    // Simulate losing the create race: the ref lookup 404s (so we attempt a create), but by the
    // time our POST lands another actor has already created the ref → GitHub answers 422. The
    // 422 is idempotent, and the outcome must be the honest "exists" (we did not create it), not
    // a misleading "created". This locks in the retriable semantics for a concurrent create.
    const state: FakeRepo = {
      repo: "o/race",
      defaultBranch: "main",
      branches: new Map([["main", "defaulthead"]]),
      creates: [],
    };
    // The git-ref lookup for the epic branch always 404s (as if it does not exist yet), while a
    // concurrent actor has "already created" it so our POST sees a 422.
    const base = githubFetch(state);
    const racingFetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = new URL(String(url));
      const method = (init?.method ?? "GET").toUpperCase();
      const path = u.pathname;
      if (method === "GET" && path === `/repos/${state.repo}/git/ref/heads/epic/raced`) {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      if (method === "POST" && path === `/repos/${state.repo}/git/refs`) {
        return Promise.resolve(jsonResponse({ message: "Reference already exists" }, 422));
      }
      return base(url, init);
    };
    const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
    const prevFetch = globalThis.fetch;
    process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
    globalThis.fetch = racingFetch as typeof fetch;
    try {
      const result = await ensureBaseBranch(state.repo, "epic/raced", "tok");
      assertEquals(result, "exists");
    } finally {
      globalThis.fetch = prevFetch;
      if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
      else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    }
  },
);

test("ensureBaseBranch: missing non-epic/* branch throws BaseBranchMustExistError", async () => {
  const state: FakeRepo = {
    repo: "o/typo",
    defaultBranch: "main",
    branches: new Map([["main", "defaulthead"]]),
    creates: [],
  };
  const err = await withGithub(state, () =>
    assertRejects(
      () => ensureBaseBranch(state.repo, "feature/typo", "tok"),
      BaseBranchMustExistError,
      "feature/typo",
    ),
  );
  assertEquals(err instanceof BaseBranchMustExistError, true);
  // A rejected non-epic/* base must never spawn a wrong-rooted branch.
  assertEquals(state.creates.length, 0);
});

// A `Depends-on:` ref that resolves to an issue (or a non-existent number) can never merge, so the
// merge-poller's dependency gate must treat it as non-blocking rather than wedging forever — the
// exact wedge behind Magikcraft/nano-bpm#806 declaring `Depends-on:` its epic tracking *issue*
// #796. `isNotAPullRequestError` is the discriminator: it must fire for both transports' "not a PR"
// signals and stay false for transient failures (which must keep the dependency blocking).
test("isNotAPullRequestError: gh GraphQL 'not a PullRequest' → true", () => {
  const err = new Error(
    "GraphQL: Could not resolve to a PullRequest with the number of 796. (repository.pullRequest)",
  );
  assertEquals(isNotAPullRequestError(err), true);
});

test("isNotAPullRequestError: token-mode 404 → true", () => {
  assertEquals(isNotAPullRequestError(new Error("github 404 Not Found")), true);
});

test("isNotAPullRequestError: transient failures stay blocking (false)", () => {
  assertEquals(isNotAPullRequestError(new Error("github 502 Bad Gateway")), false);
  assertEquals(isNotAPullRequestError(new Error("API rate limit exceeded")), false);
  assertEquals(isNotAPullRequestError(new Error("fetch failed")), false);
  assertEquals(isNotAPullRequestError(null), false);
});

// Issue #248: `fetchIssueTitle` labels the epics/feature rows with the real GitHub issue title. It
// is best-effort and MUST be tolerant of failure (returns null, never throws) so a title fetch can
// never block an epic/feature start — the caller falls back to the `owner/repo#N` key.
function withTitleFetch<T>(
  fetchImpl: typeof globalThis.fetch,
  token: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  if (token === undefined) delete process.env["GITHUB_TOKEN"];
  else process.env["GITHUB_TOKEN"] = token;
  globalThis.fetch = fetchImpl;
  const restore = () => {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    if (prevTok === undefined) delete process.env["GITHUB_TOKEN"];
    else process.env["GITHUB_TOKEN"] = prevTok;
  };
  return fn().finally(restore);
}

test("fetchIssueTitle: returns the title on a successful token-transport read", async () => {
  const stub = ((url: string | URL | Request) => {
    assertEquals(String(url).endsWith("/repos/owner/repo/issues/248"), true);
    return Promise.resolve(new Response(JSON.stringify({ title: "Surface titles" }), { status: 200 }));
  }) as typeof fetch;
  const title = await withTitleFetch(stub, "t0ken", () => fetchIssueTitle("owner/repo", 248, "t0ken"));
  assertEquals(title, "Surface titles");
});

test("fetchIssueTitle: a non-2xx response yields null (best-effort, never throws)", async () => {
  const stub = (() => Promise.resolve(new Response("nope", { status: 404 }))) as typeof fetch;
  const title = await withTitleFetch(stub, "t0ken", () => fetchIssueTitle("owner/repo", 999, "t0ken"));
  assertEquals(title, null);
});

test("fetchIssueTitle: a thrown transport error is swallowed to null", async () => {
  const stub = (() => Promise.reject(new Error("network down"))) as typeof fetch;
  const title = await withTitleFetch(stub, "t0ken", () => fetchIssueTitle("owner/repo", 7, "t0ken"));
  assertEquals(title, null);
});

test("fetchIssueTitle: token mode with no token is a no-op (null)", async () => {
  const stub = (() => {
    throw new Error("fetch must not be called without a token");
  }) as typeof fetch;
  const title = await withTitleFetch(stub, undefined, () => fetchIssueTitle("owner/repo", 7, ""));
  assertEquals(title, null);
});

// Issue #1160: `fetchIssueLabels` feeds the size-label → agent SLA mapping; best-effort like the title.
test("fetchIssueLabels: returns the label names on a successful token-transport read", async () => {
  const stub = ((url: string | URL | Request) => {
    assertEquals(String(url).endsWith("/repos/owner/repo/issues/1160/labels?per_page=100"), true);
    return Promise.resolve(new Response(JSON.stringify([{ name: "size:large" }, { name: "bug" }, { id: 3 }]), { status: 200 }));
  }) as typeof fetch;
  const labels = await withTitleFetch(stub, "t0ken", () => fetchIssueLabels("owner/repo", 1160, "t0ken"));
  assertEquals(labels, ["size:large", "bug"]);
});

test("fetchIssueLabels: a failed read yields no labels (never throws)", async () => {
  const notFound = (() => Promise.resolve(new Response("nope", { status: 404 }))) as typeof fetch;
  assertEquals(await withTitleFetch(notFound, "t0ken", () => fetchIssueLabels("owner/repo", 9, "t0ken")), []);
  const down = (() => Promise.reject(new Error("network down"))) as typeof fetch;
  assertEquals(await withTitleFetch(down, "t0ken", () => fetchIssueLabels("owner/repo", 9, "t0ken")), []);
  const never = (() => {
    throw new Error("fetch must not be called without a token");
  }) as typeof fetch;
  assertEquals(await withTitleFetch(never, undefined, () => fetchIssueLabels("owner/repo", 9, "")), []);
});

// Issue #248: `coalesceTitle` guarantees a non-blank identity for the title-led grids. A best-effort
// fetch can legitimately return "" (or whitespace) — `??` would persist that blank; `coalesceTitle`
// treats it as missing (matching the 036 backfill's `trim(title) = ''`) and falls back to the key.
test("coalesceTitle: a non-blank first candidate wins", () => {
  assertEquals(coalesceTitle("Real title", "owner/repo#1"), "Real title");
});

test("coalesceTitle: null/undefined candidates fall through to the key", () => {
  assertEquals(coalesceTitle(null, "owner/repo#1"), "owner/repo#1");
  assertEquals(coalesceTitle(undefined, "owner/repo#1"), "owner/repo#1");
});

test("coalesceTitle: a blank/whitespace title counts as missing", () => {
  assertEquals(coalesceTitle("", "owner/repo#1"), "owner/repo#1");
  assertEquals(coalesceTitle("   ", "owner/repo#1"), "owner/repo#1");
});

test("coalesceTitle: skips a blank middle candidate to the next non-blank one", () => {
  assertEquals(coalesceTitle("", "Prior title", "owner/repo#1"), "Prior title");
  assertEquals(coalesceTitle(null, "  ", "owner/repo#1"), "owner/repo#1");
});

// ── Epic promotion PR helpers (issue #299) ──────────────────────────────────
// The promotion pass opens exactly one `epic/* → <default>` PR per landed epic. These unit tests
// pin the GitHub token-transport primitives it relies on: reading PRs by head branch (idempotency
// reconciliation), creating a PR, and the `ensurePromotionPr` reuse-vs-create decision.
interface FakePulls {
  repo: string;
  // head branch → list of PRs opened from it
  byHead: Map<string, { number: number; state: string; baseRef: string }[]>;
  creates: { head: string; base: string; number: number }[];
  next: number;
}

function pullsFetch(state: FakePulls) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const method = (init?.method ?? "GET").toUpperCase();
    const path = u.pathname;
    if (method === "GET" && path === `/repos/${state.repo}/pulls`) {
      const head = (u.searchParams.get("head") ?? "").split(":").pop() ?? "";
      const list = state.byHead.get(head) ?? [];
      return Promise.resolve(
        jsonResponse(
          list.map((p) => ({
            number: p.number,
            html_url: `https://github.com/${state.repo}/pull/${p.number}`,
            state: p.state,
            base: { ref: p.baseRef },
          })),
        ),
      );
    }
    if (method === "POST" && path === `/repos/${state.repo}/pulls`) {
      // biome-ignore lint/plugin: test fixture parsing an external body shape
      const body = JSON.parse(String(init?.body ?? "{}")) as { head?: string; base?: string };
      const head = String(body.head ?? "");
      const base = String(body.base ?? "");
      const number = state.next++;
      state.creates.push({ head, base, number });
      const arr = state.byHead.get(head) ?? [];
      arr.push({ number, state: "open", baseRef: base });
      state.byHead.set(head, arr);
      return Promise.resolve(jsonResponse({ number, html_url: `https://github.com/${state.repo}/pull/${number}` }, 201));
    }
    return Promise.resolve(new Response(`unexpected ${method} ${path}`, { status: 500 }));
  };
}

async function withPulls<T>(state: FakePulls, fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = pullsFetch(state) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

function freshPulls(): FakePulls {
  return { repo: "o/r", byHead: new Map(), creates: [], next: 500 };
}

test("listPrsForHead: returns the PRs opened from a head branch", async () => {
  const state = freshPulls();
  state.byHead.set("epic/x", [{ number: 12, state: "open", baseRef: "main" }]);
  const list = await withPulls(state, () => listPrsForHead("o/r", "epic/x", "tok"));
  assertEquals(list?.length, 1);
  assertEquals(list?.[0].number, 12);
  assertEquals(list?.[0].baseRef, "main");
});

test("createPullRequest: opens a PR and returns its number + url", async () => {
  const state = freshPulls();
  const pr = await withPulls(state, () => createPullRequest("o/r", "epic/x", "main", "T", "B", "tok"));
  assertEquals(pr?.number, 500);
  assertEquals(state.creates.length, 1);
  assertEquals(state.creates[0].base, "main");
});

test("ensurePromotionPr: creates when none exists, then reuses on a re-run (idempotent)", async () => {
  const state = freshPulls();
  const first = await withPulls(state, () => ensurePromotionPr("o/r", "epic/x", "main", "T", "B", "tok"));
  assertEquals(first?.created, true);
  assertEquals(first?.number, 500);
  const second = await withPulls(state, () => ensurePromotionPr("o/r", "epic/x", "main", "T", "B", "tok"));
  assertEquals(second?.created, false);
  assertEquals(second?.number, 500);
  assertEquals(state.creates.length, 1);
});
// The shared PR-liveness gate (#342) maps live GitHub state onto one of {open, merged, closed,
// unknown} so neither durable loop (merge/convergence) can escalate against a non-open PR. A closed
// PR is terminal (abandon), a merged PR completes, and a null read stays conservative (unknown →
// proceed as before). `merged` wins over `state` because a merged PR also reports state="closed".
function prState(over: Partial<PrState>): PrState {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: "CLEAN",
    failingChecks: 0,
    failingCheckNames: [],
    presentCheckNames: [],
    pendingCheckNames: [],
    checkGateConclusions: {},
    totalChecks: 0,
    isDraft: false,
    headRefOid: null,
    mergeQueueEntry: null,
    unresolvedThreads: -1,
    ...over,
  };
}

test("classifyPrLiveness: an open PR proceeds", () => {
  assertEquals(classifyPrLiveness(prState({ state: "open" })), "open");
});

test("classifyPrLiveness: a merged PR completes (merged wins over a closed state)", () => {
  assertEquals(classifyPrLiveness(prState({ merged: true, state: "closed" })), "merged");
  assertEquals(classifyPrLiveness(prState({ merged: true, state: "merged" })), "merged");
});

test("classifyPrLiveness: a closed-not-merged PR is terminal (abandon)", () => {
  assertEquals(classifyPrLiveness(prState({ merged: false, state: "closed" })), "closed");
});

test("classifyPrLiveness: a null read (transport hiccup) is unknown — never abandons blind", () => {
  assertEquals(classifyPrLiveness(null), "unknown");
});

// ── classifyMergeability: protocol-aware required-checks backstop (issue #392) ────────────────────
//
// The merge poller must NOT merge a PR whose DECLARED-required check is red, even on a repo that
// under-specifies its GitHub-required checks (so GitHub reports the PR as UNSTABLE, i.e. "only
// non-required checks failing" from GitHub's view). `classifyMergeability` now intersects the repo's
// merge-protocol `requiredChecks[]`/`waitForChecks` against the head's latest-run-per-check
// conclusions (via `latestRunPerCheck`, preserving the #348 CANCELLED-supersede semantics) as an
// independent backstop that runs BEFORE the `mergeStateStatus` switch. These are pure unit tests.

// Build a `PrState` with sensible defaults; `over` supplies the fields a case cares about. `over`
// may pass a `rollup` shorthand (name → conclusion) that we compile into the exact per-check fields
// `classifyMergeability` reads (present/pending/conclusions), mirroring what `fetchPrState` derives.
function mergePrState(over: Partial<PrState> & { rollup?: { name: string; conclusion: string }[] } = {}): PrState {
  const { rollup, ...rest } = over;
  const base: PrState = {
    merged: false,
    state: "open",
    mergeStateStatus: "CLEAN",
    failingChecks: 0,
    failingCheckNames: [],
    totalChecks: 0,
    presentCheckNames: [],
    pendingCheckNames: [],
    checkGateConclusions: {},
    isDraft: false,
    headRefOid: "abc123",
    mergeQueueEntry: null,
    unresolvedThreads: -1,
  };
  if (rollup) {
    const bad = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
    const pendingStates = new Set(["", "PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED", "WAITING"]);
    const present: string[] = [];
    const pending: string[] = [];
    const failing: string[] = [];
    const conclusions: Record<string, string[]> = {};
    for (const c of rollup) {
      const v = c.conclusion.toUpperCase();
      present.push(c.name);
      // One entry per rollup run of the name — mirrors `checkGateConclusions` (a per-gate list).
      const gates = conclusions[c.name] ?? [];
      gates.push(pendingStates.has(v) ? "" : v);
      conclusions[c.name] = gates;
      if (pendingStates.has(v)) pending.push(c.name);
      else if (bad.has(v)) failing.push(c.name);
    }
    base.presentCheckNames = present;
    base.pendingCheckNames = pending;
    base.checkGateConclusions = conclusions;
    base.failingCheckNames = failing;
    base.failingChecks = failing.length;
    base.totalChecks = rollup.length;
  }
  return { ...base, ...rest };
}

function reqChecks(...names: string[]): RequiredCheck[] {
  return names.map((name) => ({ name, acceptedConclusions: ["success"] }));
}

function protocolWith(over: Partial<MergeProtocol>): MergeProtocol {
  return { ...DEFAULT_MERGE_PROTOCOL, ...over };
}

interface MergeCase {
  name: string;
  state: Partial<PrState> & { rollup?: { name: string; conclusion: string }[] };
  protocol?: MergeProtocol;
  want: Mergeability;
}

const MERGE_CASES: MergeCase[] = [
  // The exact defect: UNSTABLE + a red DECLARED-required check used to classify `ready` and merge.
  {
    name: "UNSTABLE + red declared-required check -> blocked (the #392 defect)",
    state: { mergeStateStatus: "UNSTABLE", rollup: [{ name: "test (22.x, simple)", conclusion: "FAILURE" }] },
    protocol: protocolWith({ requiredChecks: [{ name: "test (22.x, simple)", acceptedConclusions: ["success"] }] }),
    want: "blocked",
  },
  {
    name: "CLEAN + red declared-required check -> blocked (backstop runs before the switch)",
    state: { mergeStateStatus: "CLEAN", rollup: [{ name: "build", conclusion: "FAILURE" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("build") }),
    want: "blocked",
  },
  {
    name: "declared-required check pending -> waiting",
    state: { mergeStateStatus: "CLEAN", rollup: [{ name: "build", conclusion: "IN_PROGRESS" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("build") }),
    want: "waiting",
  },
  {
    name: "declared-required check absent from head -> waiting (absence is not a pass)",
    state: { mergeStateStatus: "CLEAN", rollup: [{ name: "lint", conclusion: "SUCCESS" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("build") }),
    want: "waiting",
  },
  {
    name: "declared-required check passing, CLEAN -> ready",
    state: { mergeStateStatus: "CLEAN", rollup: [{ name: "build", conclusion: "SUCCESS" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("build") }),
    want: "ready",
  },
  {
    name: "declared-required check passing, UNSTABLE -> ready (falls through to the switch)",
    state: { mergeStateStatus: "UNSTABLE", rollup: [{ name: "build", conclusion: "SUCCESS" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("build") }),
    want: "ready",
  },
  {
    name: "non-required check failing (not declared-required), UNSTABLE -> ready (today's behaviour)",
    state: {
      mergeStateStatus: "UNSTABLE",
      rollup: [{ name: "build", conclusion: "SUCCESS" }, { name: "flaky-optional", conclusion: "FAILURE" }],
    },
    protocol: protocolWith({ requiredChecks: reqChecks("build") }),
    want: "ready",
  },
  {
    name: "CANCELLED superseded by a newer green run on a required check -> ready (#348 semantics)",
    // `prState`'s rollup shorthand keeps one conclusion per name (latest wins); model the superseded
    // + re-run by asserting the green outcome the rollup helpers collapse to.
    state: { mergeStateStatus: "UNSTABLE", rollup: [{ name: "engine-core", conclusion: "SUCCESS" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("engine-core") }),
    want: "ready",
  },
  {
    name: "acceptedConclusions beyond [success] honoured: NEUTRAL accepted -> ready",
    state: { mergeStateStatus: "CLEAN", rollup: [{ name: "build", conclusion: "NEUTRAL" }] },
    protocol: protocolWith({ requiredChecks: [{ name: "build", acceptedConclusions: ["success", "neutral"] }] }),
    want: "ready",
  },
  {
    name: "acceptedConclusions [success] does NOT accept a NEUTRAL required conclusion -> blocked",
    state: { mergeStateStatus: "CLEAN", rollup: [{ name: "build", conclusion: "NEUTRAL" }] },
    protocol: protocolWith({ requiredChecks: [{ name: "build", acceptedConclusions: ["success"] }] }),
    want: "blocked",
  },
  {
    name: "waitForChecks:true + pending required check -> waiting even when CLEAN",
    state: { mergeStateStatus: "CLEAN", rollup: [{ name: "build", conclusion: "QUEUED" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("build"), waitForChecks: true }),
    want: "waiting",
  },
  // ── DIRTY outranks an ABSENT/PENDING required check (issue #929) ─────────────────────────────
  // GitHub does not run `pull_request` workflows on a PR with merge conflicts, so a DIRTY head
  // reports its declared-required checks as ABSENT (or skipped). Mapping that absence to `waiting`
  // deadlocks the merge loop: the checks can never arrive until the conflict is resolved, and the
  // conflict is never routed to the rebase arm because the checks read as "not yet run". The
  // conflict is ground truth whose remedy (a rebase) is also exactly what re-triggers CI, so DIRTY
  // outranks absence — but NOT a red declared-required check, which still routes to fix-ci.
  {
    name: "DIRTY + declared-required check ABSENT -> conflict, not waiting (the #929 deadlock)",
    state: { mergeStateStatus: "DIRTY", rollup: [{ name: "summary", conclusion: "SKIPPED" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("typecheck + test (Node)", "whole-repo invariants") }),
    want: "conflict",
  },
  {
    name: "DIRTY + no check runs at all -> conflict (absence is a consequence of the conflict)",
    state: { mergeStateStatus: "DIRTY" },
    protocol: protocolWith({ requiredChecks: reqChecks("build"), waitForChecks: true }),
    want: "conflict",
  },
  {
    name: "DIRTY + declared-required check PENDING -> conflict (rebase, then CI re-runs on the new head)",
    state: { mergeStateStatus: "DIRTY", rollup: [{ name: "build", conclusion: "QUEUED" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("build") }),
    want: "conflict",
  },
  {
    name: "DIRTY + declared-required check present-but-unconcluded -> conflict",
    state: { mergeStateStatus: "DIRTY", rollup: [{ name: "build", conclusion: "IN_PROGRESS" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("build") }),
    want: "conflict",
  },
  {
    name: "DIRTY + RED declared-required check -> blocked (a red check still outranks the conflict)",
    state: { mergeStateStatus: "DIRTY", rollup: [{ name: "build", conclusion: "FAILURE" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("build") }),
    want: "blocked",
  },
  {
    name: "DIRTY + green declared-required checks -> conflict (unchanged pre-#929 behaviour)",
    state: { mergeStateStatus: "DIRTY", rollup: [{ name: "build", conclusion: "SUCCESS" }] },
    protocol: protocolWith({ requiredChecks: reqChecks("build") }),
    want: "conflict",
  },
];

for (const c of MERGE_CASES) {
  test(`classifyMergeability: ${c.name}`, () => {
    assertEquals(classifyMergeability(mergePrState(c.state), c.protocol), c.want);
  });
}

// Empty requiredChecks (the DEFAULT protocol) — behaviour must be IDENTICAL to today across every
// mergeStateStatus, whether a protocol is passed or omitted entirely.
const DEFAULT_BEHAVIOUR: { status: string; failingChecks?: number; want: Mergeability }[] = [
  { status: "CLEAN", want: "ready" },
  { status: "HAS_HOOKS", want: "ready" },
  { status: "UNSTABLE", want: "ready" },
  { status: "BEHIND", want: "ready" },
  { status: "DIRTY", want: "conflict" },
  { status: "BLOCKED", failingChecks: 1, want: "blocked" },
  { status: "BLOCKED", failingChecks: 0, want: "waiting" },
  { status: "UNKNOWN", want: "waiting" },
  { status: "", want: "waiting" },
];

for (const c of DEFAULT_BEHAVIOUR) {
  test(`classifyMergeability: empty requiredChecks keeps today's behaviour (${c.status || "''"} -> ${c.want})`, () => {
    const s = prState({ mergeStateStatus: c.status, failingChecks: c.failingChecks ?? 0 });
    // Explicit default protocol and omitted-protocol must agree.
    assertEquals(classifyMergeability(s, DEFAULT_MERGE_PROTOCOL), c.want);
    assertEquals(classifyMergeability(s), c.want);
  });
}

// Token mode: the transport can't enumerate checks (`failingChecks === -1`, empty per-check lists),
// so even a repo that declares requiredChecks must fall through to today's `mergeStateStatus`
// behaviour — the backstop must NEVER newly block or wait when checks are unenumerable.
const TOKEN_MODE: { status: string; want: Mergeability }[] = [
  { status: "CLEAN", want: "ready" },
  { status: "UNSTABLE", want: "ready" },
  { status: "BLOCKED", want: "waiting" }, // failingChecks<0 → conservative wait, exactly as before
  { status: "DIRTY", want: "conflict" },
  { status: "UNKNOWN", want: "waiting" },
];

for (const c of TOKEN_MODE) {
  test(`classifyMergeability: token mode falls through, never newly blocks (${c.status} -> ${c.want})`, () => {
    const s = prState({
      mergeStateStatus: c.status,
      failingChecks: -1,
      totalChecks: -1,
      presentCheckNames: [],
      pendingCheckNames: [],
      checkGateConclusions: {},
    });
    const protocol = protocolWith({ requiredChecks: reqChecks("build"), waitForChecks: true });
    assertEquals(classifyMergeability(s, protocol), c.want);
  });
}

// ── Same-named checks from different triggering events are different gates (issue #955) ─────────
//
// One workflow file with both `pull_request` and `push` jobs named `build` puts two runs named
// `build` on the same head SHA. Grouping the rollup by display name alone kept the NEWER run, so a
// red required `pull_request` `build` was collapsed away by a green `push` `build` 4s later —
// `failingChecks` read 0, `classifyBlockedCause` could not see the failed required check, the
// poller classified `waiting`, and `senior:fix-ci` never ran (camunda/console-api-js#17). These
// tests walk the exact observed rollup through the derivation helpers into the classifier — no
// merge-protocol file required.

test("#955 classifier walk: red PR `build` + newer green push `build` + pending CLA, BLOCKED -> blocked", () => {
  // The exact head `641c7ee9` rollup shape from camunda/console-api-js#17.
  const rollup = [
    { name: "build", event: "pull_request", conclusion: "FAILURE", status: "COMPLETED", startedAt: "2026-11-12T00:30:00Z", completedAt: "2026-11-12T00:41:34Z" },
    { name: "build", event: "push", conclusion: "SUCCESS", status: "COMPLETED", startedAt: "2026-11-12T00:41:30Z", completedAt: "2026-11-12T00:41:38Z" },
    { context: "license/cla", state: "PENDING", createdAt: "2026-11-12T00:30:05Z" },
  ];
  const names = failingCheckNames(rollup);
  assertEquals(names, ["build"], "the red required pull_request run survives the collapse and names the gate");
  const s = prState({
    mergeStateStatus: "BLOCKED",
    failingChecks: names.length,
    failingCheckNames: names,
    unresolvedThreads: 0,
  });
  // No merge-protocol file on the repo — the default protocol declares no requiredChecks.
  assertEquals(classifyBlockedCause(s), "checks");
  assertEquals(classifyMergeability(s), "blocked", "the merge loop must route to fix-ci, not park on wait-mergeable");
  assertEquals(classifyMergeability(s, DEFAULT_MERGE_PROTOCOL), "blocked");
});

test("#955 classifier walk: the same rollup ALSO blocks a ruleset-declared required `build`", () => {
  // Even with #901's ruleset-sourced requiredChecks, the collapsed-away red run made
  // `requiredChecksVerdict` return "pass". With the fix the required `build` reads FAILURE.
  const rollup = [
    { name: "build", event: "pull_request", conclusion: "FAILURE", status: "COMPLETED", completedAt: "2026-11-12T00:41:34Z" },
    { name: "build", event: "push", conclusion: "SUCCESS", status: "COMPLETED", completedAt: "2026-11-12T00:41:38Z" },
  ];
  const conclusions = checkGateConclusions(rollup);
  assertEquals(conclusions.build, ["FAILURE", "SUCCESS"], "each retained gate keeps its own conclusion");
  const s = prState({
    mergeStateStatus: "BLOCKED",
    failingChecks: 1,
    failingCheckNames: ["build"],
    presentCheckNames: ["build"],
    checkGateConclusions: conclusions,
    unresolvedThreads: 0,
  });
  assertEquals(classifyMergeability(s, protocolWith({ requiredChecks: reqChecks("build") })), "blocked");
});

test("#955: a genuinely non-required red check of a colliding name does not newly block a CLEAN PR", () => {
  // UNSTABLE + only an OPTIONAL red check stays "ready" — the fix must not turn every cross-event
  // red run into a merge block when GitHub itself says only non-required checks failed.
  const rollup = [
    { name: "build", event: "pull_request", conclusion: "SUCCESS", status: "COMPLETED", completedAt: "2026-11-12T00:41:34Z" },
    { name: "build", event: "push", conclusion: "FAILURE", status: "COMPLETED", completedAt: "2026-11-12T00:41:38Z" },
  ];
  const names = failingCheckNames(rollup);
  assertEquals(names, ["build"], "the optional red push run is still reported as failing");
  const s = prState({
    mergeStateStatus: "UNSTABLE",
    failingChecks: names.length,
    failingCheckNames: names,
    unresolvedThreads: -1,
  });
  assertEquals(classifyMergeability(s), "ready", "UNSTABLE means only non-required checks failing — still mergeable");
});

test("#955: token mode (failingChecks === -1) is unchanged", () => {
  const s = prState({
    mergeStateStatus: "BLOCKED",
    failingChecks: -1,
    totalChecks: -1,
    presentCheckNames: [],
    pendingCheckNames: [],
    checkGateConclusions: {},
    unresolvedThreads: 0,
  });
  assertEquals(classifyMergeability(s), "waiting", "unenumerable checks stay conservative — never newly blocked");
});

// ── PR #957 review: per-gate conclusions drive the required-check verdict ───────────────────────
//
// Same-named runs from different events are different gates, so a required name can carry SEVERAL
// terminal conclusions. The verdict must (a) route a settled rejection to fix-ci even while a
// same-named sibling gate is still pending, and (b) require EVERY retained gate to satisfy
// `acceptedConclusions` — a single accepted gate must not whitewash a rejected sibling.

test("#957: a settled FAILURE required gate routes to fix-ci even while a same-named sibling is pending", () => {
  // A red PR `build` plus an in-progress push `build`: pending must not mask the settled failure.
  const s = prState({
    mergeStateStatus: "BLOCKED",
    failingChecks: 1,
    failingCheckNames: ["build"],
    presentCheckNames: ["build"],
    pendingCheckNames: ["build"], // the push gate is still running
    checkGateConclusions: { build: ["FAILURE", ""] }, // PR gate failed, push gate in-flight
    unresolvedThreads: 0,
  });
  assertEquals(
    classifyMergeability(s, protocolWith({ requiredChecks: reqChecks("build") })),
    "blocked",
    "a settled rejected gate owns remediation now — a pending sibling must not delay fix-ci",
  );
});

test("#957: a SUCCESS gate does not satisfy a success-only required check while a NEUTRAL sibling gate exists", () => {
  // Every retained gate must be accepted: a green PR `build` + a NEUTRAL push `build` is rejected.
  const s = prState({
    mergeStateStatus: "CLEAN",
    failingChecks: 0,
    presentCheckNames: ["build"],
    pendingCheckNames: [],
    checkGateConclusions: { build: ["SUCCESS", "NEUTRAL"] },
    unresolvedThreads: 0,
  });
  assertEquals(
    classifyMergeability(s, protocolWith({ requiredChecks: reqChecks("build") })),
    "blocked",
    "a same-named NEUTRAL gate rejects a success-only required check even alongside a SUCCESS gate",
  );
});

test("#957: a SUCCESS gate does not satisfy a success-only required check while a SKIPPED sibling gate exists", () => {
  const s = prState({
    mergeStateStatus: "CLEAN",
    failingChecks: 0,
    presentCheckNames: ["build"],
    pendingCheckNames: [],
    checkGateConclusions: { build: ["SUCCESS", "SKIPPED"] },
    unresolvedThreads: 0,
  });
  assertEquals(
    classifyMergeability(s, protocolWith({ requiredChecks: reqChecks("build") })),
    "blocked",
    "a same-named SKIPPED gate rejects a success-only required check even alongside a SUCCESS gate",
  );
});

test("#957: every gate accepted passes; a NEUTRAL sibling is fine when the protocol accepts neutral", () => {
  const s = prState({
    mergeStateStatus: "CLEAN",
    failingChecks: 0,
    presentCheckNames: ["build"],
    pendingCheckNames: [],
    checkGateConclusions: { build: ["SUCCESS", "NEUTRAL"] },
    unresolvedThreads: 0,
  });
  assertEquals(
    classifyMergeability(s, protocolWith({ requiredChecks: [{ name: "build", acceptedConclusions: ["success", "neutral"] }] })),
    "ready",
    "when every retained gate's conclusion is accepted the required check is satisfied",
  );
});

test("#957: a still-pending only gate (no settled conclusion) waits, never passes", () => {
  const s = prState({
    mergeStateStatus: "CLEAN",
    failingChecks: 0,
    presentCheckNames: ["build"],
    pendingCheckNames: ["build"],
    checkGateConclusions: { build: [""] },
    unresolvedThreads: 0,
  });
  assertEquals(
    classifyMergeability(s, protocolWith({ requiredChecks: reqChecks("build") })),
    "waiting",
    "a required check with no settled gate is not-yet-concluded → waiting, not pass",
  );
});

// ── Draft PRs are never landable (issue #454) ────────────────────────────────────────────────────
//
// A draft PR with green checks reports `mergeStateStatus: CLEAN`, so the old `mergeStateStatus`
// switch classified it `"ready"` → the poller attempted the merge → GitHub refused it (draft) → a
// misleading "the merge attempt did not land (result: blocked), investigate why GitHub refused"
// escalation. A draft is *categorically* not landable regardless of checks, and the remedy is
// always the same (mark it ready), so `isDraft` outranks every other signal and yields a
// first-class `"draft"` verdict the model can escalate with an actionable message.
test("classifyMergeability: a draft PR is never ready — even with green checks (issue #454)", () => {
  // CLEAN + green rollup would be `"ready"` if `isDraft` were ignored.
  assertEquals(classifyMergeability(mergePrState({ mergeStateStatus: "CLEAN", isDraft: true })), "draft");
  assertEquals(
    classifyMergeability(
      mergePrState({ mergeStateStatus: "CLEAN", isDraft: true, rollup: [{ name: "build", conclusion: "SUCCESS" }] }),
      protocolWith({ requiredChecks: reqChecks("build") }),
    ),
    "draft",
  );
});

test("classifyMergeability: draft outranks every mergeStateStatus (issue #454)", () => {
  for (const status of ["CLEAN", "HAS_HOOKS", "UNSTABLE", "BEHIND", "DIRTY", "BLOCKED", "UNKNOWN", ""]) {
    assertEquals(
      classifyMergeability(prState({ mergeStateStatus: status, isDraft: true })),
      "draft",
      `draft should outrank ${status || "''"}`,
    );
  }
});

test("classifyMergeability: a non-draft PR is unaffected (regression guard, issue #454)", () => {
  assertEquals(classifyMergeability(prState({ mergeStateStatus: "CLEAN", isDraft: false })), "ready");
});

// ── BLOCKED-cause classification (issue #921) ────────────────────────────────────────────────────
//
// GitHub reports one flat `mergeStateStatus: BLOCKED` for several distinct causes. Before the fix,
// `classifyMergeability` mapped `BLOCKED` with no failing checks to `"waiting"` — so a PR blocked
// ONLY by unresolved review threads (branch protection `required_conversation_resolution`, checks
// green) was never published to the merge loop; the mergeable-wait timer fired, the stall probe
// re-derived the same `"waiting"`, and after the stall budget the escalation read "GitHub never
// settled this PR's mergeability" — when GitHub HAD settled (MERGEABLE/BLOCKED). The classifier now
// distinguishes the causes: unresolved threads are a settled `review-threads` verdict the loop
// routes back into convergence; a failed required check stays `blocked` (fix-ci); an unreadable
// cause stays a conservative `waiting`.

test("classifyBlockedCause: a failing required check is the 'checks' cause", () => {
  assertEquals(classifyBlockedCause(prState({ failingChecks: 2, unresolvedThreads: 3 })), "checks");
  assertEquals(classifyBlockedCause(prState({ failingChecks: 1, unresolvedThreads: -1 })), "checks");
});

test("classifyBlockedCause: green checks + unresolved threads is the 'review-threads' cause", () => {
  assertEquals(classifyBlockedCause(prState({ failingChecks: 0, unresolvedThreads: 1 })), "review-threads");
  assertEquals(classifyBlockedCause(prState({ failingChecks: 0, unresolvedThreads: 5 })), "review-threads");
});

test("classifyBlockedCause: green checks + zero unresolved threads is the 'reviews' cause", () => {
  // Everything the loop can act on is clear, yet GitHub still blocks → a required human review
  // approval (or code-owner review) is outstanding.
  assertEquals(classifyBlockedCause(prState({ failingChecks: 0, unresolvedThreads: 0 })), "reviews");
});

test("classifyBlockedCause: an unprobed or unenumerable read is 'unknown' (never fabricates a cause)", () => {
  // Threads not probed (-1) — the pre-#921 default for every non-merge-stage read.
  assertEquals(classifyBlockedCause(prState({ failingChecks: 0, unresolvedThreads: -1 })), "unknown");
  // Token mode: checks unenumerable (-1) even with threads probed.
  assertEquals(classifyBlockedCause(prState({ failingChecks: -1, unresolvedThreads: 0 })), "unknown");
  assertEquals(classifyBlockedCause(prState({ failingChecks: -1, unresolvedThreads: 2 })), "unknown");
});

test("classifyBlockedCause: a pending check keeps the cause 'unknown' — zero failing ≠ green (PR #922 review)", () => {
  // Queued/running checks are tracked in `pendingCheckNames`, not `failingChecks`. While any check
  // is still in flight the BLOCKED cause is undetermined (the pending run may come back red), so no
  // thread/approval cause may be assigned — the caller keeps waiting.
  assertEquals(
    classifyBlockedCause(prState({ failingChecks: 0, pendingCheckNames: ["build"], unresolvedThreads: 2 })),
    "unknown",
  );
  assertEquals(
    classifyBlockedCause(prState({ failingChecks: 0, pendingCheckNames: ["build"], unresolvedThreads: 0 })),
    "unknown",
  );
});

test("classifyMergeability: BLOCKED + green checks + unresolved threads is a settled 'review-threads' verdict (#921)", () => {
  // The incident shape (nano-bpm#1427): MERGEABLE/BLOCKED, all required checks green, ≥1 unresolved
  // Copilot thread. Before the fix this read as "waiting" and escalated as "never settled".
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "BLOCKED", failingChecks: 0, unresolvedThreads: 2 })),
    "review-threads",
  );
});

test("classifyMergeability: BLOCKED + failing checks still routes to fix-ci, threads or not (#921)", () => {
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "BLOCKED", failingChecks: 1, unresolvedThreads: 2 })),
    "blocked",
  );
});

test("classifyMergeability: BLOCKED with an unprobed thread read keeps waiting conservatively (#921)", () => {
  // `unresolvedThreads: -1` (not probed / unreadable) must never fabricate the review-threads
  // verdict — the PR keeps polling exactly as before #921.
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "BLOCKED", failingChecks: 0, unresolvedThreads: -1 })),
    "waiting",
  );
  // Token mode (checks unenumerable) likewise stays a conservative wait.
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "BLOCKED", failingChecks: -1, unresolvedThreads: 0 })),
    "waiting",
  );
});

test("classifyMergeability: BLOCKED + green checks + zero unresolved threads keeps waiting, gated on resolution (#921)", () => {
  // A required human review holds the merge. The verdict stays "waiting" (the poller keeps
  // watching), and the merge-stall escalation names the specific cause once the budget exhausts —
  // the merge step never fires while the block stands.
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "BLOCKED", failingChecks: 0, unresolvedThreads: 0 })),
    "waiting",
  );
});

test("classifyMergeability: an opted-in read with unresolved threads is never merge-ready — the merge-stage thread gate (#921, PR #922 review)", () => {
  // Issue #921's merge contract is ZERO unresolved threads — independent of `mergeStateStatus`. A
  // repo WITHOUT branch-protection `required_conversation_resolution` reports a thread-blocked PR
  // CLEAN/UNSTABLE (mergeable by GitHub's rules), but the threads are review findings the loop
  // converges with, so an opted-in (`withReviewThreads`) merge-stage read routes the PR back into
  // convergence instead of landing over them.
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "CLEAN", failingChecks: 0, unresolvedThreads: 3 })),
    "review-threads",
  );
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "UNSTABLE", failingChecks: 0, unresolvedThreads: 3 })),
    "review-threads",
  );
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "HAS_HOOKS", failingChecks: 0, unresolvedThreads: 1 })),
    "review-threads",
  );
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "BEHIND", failingChecks: 0, unresolvedThreads: 1 })),
    "review-threads",
  );
});

test("classifyMergeability: an UNPROBED read keeps the pre-#921 verdicts — non-merge-stage callers are untouched (#921)", () => {
  // `unresolvedThreads: -1` (the probe not opted into — e.g. the readiness `pr` probe's
  // `matchPr`) must never fabricate the review-threads verdict: the mergeStateStatus switch
  // governs, exactly as before #921.
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "CLEAN", failingChecks: 0, unresolvedThreads: -1 })),
    "ready",
  );
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "UNSTABLE", failingChecks: 0, unresolvedThreads: -1 })),
    "ready",
  );
});

test("classifyMergeability: BLOCKED with pending checks keeps waiting — no cause off a half-settled rollup (PR #922 review)", () => {
  // Zero failing checks with a check still queued/running is not "checks green": the BLOCKED cause
  // is undetermined until the pending run concludes, so the verdict stays a conservative wait even
  // with open threads.
  assertEquals(
    classifyMergeability(
      prState({ mergeStateStatus: "BLOCKED", failingChecks: 0, pendingCheckNames: ["build"], unresolvedThreads: 2 }),
    ),
    "waiting",
  );
});

test("classifyMergeability: known unresolved threads never reach 'ready' when checks are NOT settled (PR #922 review, thread 2)", () => {
  // The pre-switch thread gate must hold the merge even when the checks aren't green: a token-mode
  // CLEAN PR has `failingChecks === -1` (checks unenumerable), and an UNSTABLE PR can have a failing
  // non-required check. Without conversation-resolution protection, `pollMerges` would otherwise
  // authorise merging over the open threads. The threads still block the merge, but a failing check
  // owns remediation (`blocked` → fix-ci) while a pending / unenumerable check holds `waiting` —
  // either way the verdict is never `ready`.
  // Token mode: checks unenumerable (failingChecks -1), threads open, CLEAN → waiting (not ready).
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "CLEAN", failingChecks: -1, unresolvedThreads: 2 })),
    "waiting",
  );
  // UNSTABLE with a failing non-required check + open threads → the failing check owns remediation
  // (`blocked` → fix-ci), never `ready`: the merge never lands over the open threads.
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "UNSTABLE", failingChecks: 1, unresolvedThreads: 2 })),
    "blocked",
  );
  // A pending check + open threads on a CLEAN PR → waiting (not ready).
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "CLEAN", failingChecks: 0, pendingCheckNames: ["build"], unresolvedThreads: 2 })),
    "waiting",
  );
  // …and a BLOCKED PR with a failing required check + open threads still routes to fix-ci (the
  // check owns remediation), NOT to a review round on top of the CI problem.
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "BLOCKED", failingChecks: 1, unresolvedThreads: 2 })),
    "blocked",
  );
});

test("classifyMergeability: a FAILED opted-in thread probe is never merge-ready — it holds waiting (PR #922 review, thread 1)", () => {
  // `unresolvedThreads === THREAD_PROBE_FAILED (-2)` means the merge-stage read opted into the
  // probe but it errored, so the thread count is UNKNOWN. That must NOT collapse to the unprobed
  // `-1` (which would let a CLEAN PR classify `ready` and merge over threads that were never
  // verified resolved). The verdict is a conservative `waiting` for every mergeable state.
  for (const mergeStateStatus of ["CLEAN", "HAS_HOOKS", "UNSTABLE", "BEHIND"]) {
    assertEquals(
      classifyMergeability(prState({ mergeStateStatus, failingChecks: 0, unresolvedThreads: THREAD_PROBE_FAILED })),
      "waiting",
      `${mergeStateStatus} with a failed thread probe must hold waiting, never ready`,
    );
  }
  // BLOCKED with a failed probe also stays waiting (the cause is unknown — never fabricate one).
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "BLOCKED", failingChecks: 0, unresolvedThreads: THREAD_PROBE_FAILED })),
    "waiting",
  );
  // …and the BLOCKED-cause classifier likewise refuses to assign a cause off a failed probe.
  assertEquals(classifyBlockedCause(prState({ failingChecks: 0, unresolvedThreads: THREAD_PROBE_FAILED })), "unknown");
});

test("classifyMergeability: a known merge conflict is never suppressed by the thread gate (PR #922 review, thread 1)", () => {
  // `mergeStateStatus: "DIRTY"` is GitHub's ground-truth "the head conflicts with the base" signal —
  // its remedy is a rebase, dispatched off the `conflict` verdict. A thread-probe read must never
  // mask it: a FAILED probe (`THREAD_PROBE_FAILED`, `-2`) returning `waiting` before the switch would
  // park a KNOWN conflict forever (neither the poller nor the stall probe dispatches the rebase), and
  // an OPEN thread count returning `review-threads`/`waiting` would route a conflict into a review
  // round that cannot clear it. The conflict outranks the thread gate either way.
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "DIRTY", failingChecks: 0, unresolvedThreads: THREAD_PROBE_FAILED })),
    "conflict",
    "DIRTY + a failed thread probe still surfaces the known conflict (rebase), not a blind wait",
  );
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "DIRTY", failingChecks: 0, unresolvedThreads: 3 })),
    "conflict",
    "DIRTY + open threads still surfaces the known conflict (rebase), not a review round",
  );
  // …and an UNPROBED read keeps the pre-#921 conflict verdict (unchanged).
  assertEquals(
    classifyMergeability(prState({ mergeStateStatus: "DIRTY", failingChecks: 0, unresolvedThreads: -1 })),
    "conflict",
  );
  // A red DECLARED-required check still outranks even the conflict: a conflicting PR whose CI is
  // also red routes to fix-ci (the check owns remediation), not a doomed rebase. This preserves the
  // required-checks backstop's priority over the `mergeStateStatus` switch.
  assertEquals(
    classifyMergeability(
      prState({
        mergeStateStatus: "DIRTY",
        failingChecks: 1,
        presentCheckNames: ["build"],
        checkGateConclusions: { build: ["FAILURE"] },
        unresolvedThreads: 2,
      }),
      { requiredChecks: [{ name: "build", acceptedConclusions: ["SUCCESS"] }] },
    ),
    "blocked",
    "a red declared-required check owns remediation even over a known conflict",
  );
});

test("classifyMergeability: the declared required-check verdict outranks the settled-thread verdict (PR #922 review, thread 2)", () => {
  // The `unresolvedThreads > 0` arm must consult `requiredChecksVerdict` before assigning
  // `review-threads`: a repo whose protocol declares a success-only required check reads a NEUTRAL
  // build as `blocked` (fix-ci), and an absent declared-required check reads as `waiting` — starting
  // a convergence round on top of either begins remediation before the check requirements are met.
  const successOnly = { requiredChecks: [{ name: "build", acceptedConclusions: ["SUCCESS"] }] };
  // NEUTRAL build rejected by the success-only protocol + open threads → the required check owns
  // remediation (`blocked` → fix-ci), NOT `review-threads`.
  assertEquals(
    classifyMergeability(
      prState({
        mergeStateStatus: "CLEAN",
        failingChecks: 0,
        presentCheckNames: ["build"],
        checkGateConclusions: { build: ["NEUTRAL"] },
        unresolvedThreads: 2,
      }),
      successOnly,
    ),
    "blocked",
    "a NEUTRAL required check rejected by a success-only protocol keeps fix-ci priority over threads",
  );
  // An absent declared-required check + open threads → `waiting` (the not-yet-run required check
  // owns the verdict), NOT `review-threads`.
  assertEquals(
    classifyMergeability(
      prState({ mergeStateStatus: "CLEAN", failingChecks: 0, presentCheckNames: [], unresolvedThreads: 2 }),
      successOnly,
    ),
    "waiting",
    "an absent declared-required check holds waiting before the threads route to convergence",
  );
  // …and when every declared-required check IS satisfied, the open threads still own the verdict.
  assertEquals(
    classifyMergeability(
      prState({
        mergeStateStatus: "CLEAN",
        failingChecks: 0,
        presentCheckNames: ["build"],
        checkGateConclusions: { build: ["SUCCESS"] },
        unresolvedThreads: 2,
      }),
      successOnly,
    ),
    "review-threads",
    "satisfied required checks leave the open threads owning the verdict",
  );
});

// `checkConclusions` must report a terminal conclusion per check but normalise a STILL-IN-FLIGHT run
// to "" for BOTH rollup shapes — a CheckRun whose `status` is not COMPLETED, and a legacy
// StatusContext whose `state` is PENDING/EXPECTED — so a caller never mistakes a pending
// status-context's upper-cased `state` (e.g. "PENDING") for a terminal conclusion.
test("checkConclusions: in-flight runs map to '' for both CheckRun and StatusContext shapes", () => {
  const got = checkConclusions([
    { name: "ci-success", status: "COMPLETED", conclusion: "SUCCESS" },
    { name: "ci-failure", status: "COMPLETED", conclusion: "FAILURE" },
    { name: "ci-running", status: "IN_PROGRESS" }, // CheckRun in flight -> ""
    { name: "ci-queued", status: "QUEUED" }, // CheckRun queued -> ""
    { context: "legacy-pending", state: "PENDING" }, // StatusContext in flight -> ""
    { context: "legacy-expected", state: "EXPECTED" }, // StatusContext in flight -> ""
    { context: "legacy-error", state: "ERROR" }, // StatusContext terminal -> preserved
  ]);
  assertEquals(got, {
    "ci-success": "SUCCESS",
    "ci-failure": "FAILURE",
    "ci-running": "",
    "ci-queued": "",
    "legacy-pending": "",
    "legacy-expected": "",
    "legacy-error": "ERROR",
  });
});

// ── fetchBranchHead — the atomic branch-ref reader (issue #786) ──────────────
//
// The no-progress guard reads the branch ref (git/ref/heads/<branch>), updated ATOMICALLY with the
// push, rather than the PR object's asynchronously-denormalized head.sha, so a lagging PR projection
// can never fabricate a stale-but-valid no-advance escalation. Force the token transport and stub
// `globalThis.fetch` to serve the git-ref endpoint.
async function withRefFetch<T>(
  serve: (path: string) => { status: number; body: unknown },
  fn: () => Promise<T>,
): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = ((url: string | URL | Request): Promise<Response> => {
    const path = new URL(String(url)).pathname.replace(/^\/repos\//, "");
    const { status, body } = serve(path);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

test("fetchBranchHead: returns the branch ref's atomic head SHA", async () => {
  const sha = await withRefFetch(
    (path) => {
      assertEquals(path, "o/r/git/ref/heads/feat/x");
      return { status: 200, body: { object: { sha: "deadbeef" } } };
    },
    () => fetchBranchHead("o/r", "feat/x", "tok"),
  );
  assertEquals(sha, "deadbeef");
});

test("fetchBranchHead: a 404 (branch absent) resolves to null, never throws", async () => {
  const sha = await withRefFetch(
    () => ({ status: 404, body: { message: "Not Found" } }),
    () => fetchBranchHead("o/r", "feat/missing", "tok"),
  );
  assertEquals(sha, null);
});

test("fetchBranchHead: a malformed 2xx (no object.sha) throws — only a 404 proves absence (#1142)", async () => {
  for (const body of [[], {}, { object: {} }, { object: { sha: "" } }, null]) {
    let threw = false;
    try {
      await withRefFetch(() => ({ status: 200, body }), () => fetchBranchHead("o/r", "feat/x", "tok"));
    } catch {
      threw = true;
    }
    assertEquals(threw, true, `body ${JSON.stringify(body)} must throw`);
  }
});

test("fetchBranchHead: no usable transport (token mode, empty token) resolves to null, never throws", async () => {
  // The documented contract promises `null` when no transport is usable, matching fetchPrHead /
  // fetchPrBase — a missing token under the token transport must not surface an exception to callers
  // relying on the Promise<string | null> shape.
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  try {
    const sha = await fetchBranchHead("o/r", "feat/x", "");
    assertEquals(sha, null);
  } finally {
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
});

// ── fetchPrHead — the PR head reader surfaces the head branch's OWNING repo (issue #786) ─────
//
// The no-progress head reader resolves the head ref in `headRepo`, so a cross-repo (fork) PR reads
// the fork's ref, not a same-named branch in the base repo (which would resolve to an unrelated
// SHA). These assert the transport-level mapping of the source repository through `fetchPrHead`'s
// REST branch (forced via the token transport), which the handler-level tests — injecting an
// already-parsed `{ headRepo }` — do not exercise.
test("fetchPrHead: REST maps head.repo.full_name to the fork's source repository", async () => {
  const head = await withRefFetch(
    (path) => {
      assertEquals(path, "base/repo/pulls/789");
      return {
        status: 200,
        body: {
          head: { ref: "feat/x", sha: "cafef00d", repo: { full_name: "fork-owner/repo", default_branch: "trunk" } },
          base: { ref: "main" },
          maintainer_can_modify: true,
        },
      };
    },
    () => fetchPrHead("base/repo", 789, "tok"),
  );
  // Issue #1441: `maintainer_can_modify` decides whether the loop can push fixes to the fork.
  assertEquals(head, { headRef: "feat/x", headSha: "cafef00d", baseRef: "main", headRepo: "fork-owner/repo", headDefaultBranch: "trunk", maintainerCanModify: true });
});

test("fetchPrHead: REST fails open to headRepo=null when the head repo is absent (deleted fork)", async () => {
  const head = await withRefFetch(
    () => ({
      status: 200,
      body: { head: { ref: "feat/x", sha: "cafef00d", repo: null }, base: { ref: "main" } },
    }),
    () => fetchPrHead("base/repo", 789, "tok"),
  );
  // A null head repo must surface as headRepo=null (the reader then fails open), never the base repo.
  assertEquals(head?.headRepo, null);
});

test("fetchPrHead: no usable transport (token mode, empty token) resolves to null, never throws", async () => {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  try {
    const head = await fetchPrHead("o/r", 1, "");
    assertEquals(head, null);
  } finally {
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
});

// A branch name may legally contain `#`, `?`, or spaces. The reader must percent-encode each ref
// SEGMENT (preserving `/`) before building the API path/URL — otherwise a `#` starts a URL fragment,
// the path is truncated to the wrong ref, and the no-progress guard fails open (issue #786).
test("fetchBranchHead: percent-encodes a special-character branch ref (preserving '/')", async () => {
  const sha = await withRefFetch(
    (path) => {
      // The `#` must survive as %23 inside the path, not truncate it into a URL fragment.
      assertEquals(path, "o/r/git/ref/heads/feat/x%23123");
      return { status: 200, body: { object: { sha: "cafef00d" } } };
    },
    () => fetchBranchHead("o/r", "feat/x#123", "tok"),
  );
  assertEquals(sha, "cafef00d");
});

// ── No-advance self-heal transports (issue #818) ────────────────────────────
// The self-heal's compare (`compareCommits`) and NON-force ref move (`updateBranchRef`) are
// safety-critical: a regression in the ahead/behind parsing or the `force:false` / 422-refusal
// handling silently changes whether a recovery mutates a PR head. These pin the token transport of
// both — a request-capturing fetch stub so the method/body/path and the refusal branch are covered.
async function withCapturingFetch<T>(
  serve: (req: { path: string; method: string; body: unknown }) => { status: number; statusText?: string; body: unknown },
  fn: () => Promise<T>,
): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(url)).pathname.replace(/^\/repos\//, "");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const { status, statusText, body: resp } = serve({ path, method, body });
    return Promise.resolve(new Response(JSON.stringify(resp), { status, statusText }));
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

test("compareCommits: parses an 'ahead' fast-forward response and encodes the compare refs", async () => {
  const cmp = await withCapturingFetch(
    ({ path, method }) => {
      assertEquals(method, "GET");
      // Each ref segment is percent-encoded (`#` → %23) around the compare API's own `...` separator.
      assertEquals(path, "o/r/compare/feat/x%23123...deadbeef");
      return { status: 200, body: { status: "ahead", ahead_by: 3, behind_by: 0 } };
    },
    () => compareCommits("o/r", "feat/x#123", "deadbeef", "tok"),
  );
  assertEquals(cmp, { status: "ahead", aheadBy: 3, behindBy: 0 });
});

test("compareCommits: coerces an unknown status to 'diverged' and defaults missing counts to 0", async () => {
  const cmp = await withCapturingFetch(
    () => ({ status: 200, body: { status: "wat" } }),
    () => compareCommits("o/r", "base", "head", "tok"),
  );
  assertEquals(cmp, { status: "diverged", aheadBy: 0, behindBy: 0 });
});

// Reject COERCED/UNSAFE compare counts at the transport boundary (Copilot review of #819). A bare
// `Number(...)` would turn a malformed/tampered response into a spurious ancestry proof — a string
// `"1"` or boolean `true` coerces to `1`, and an unsafe magnitude passes `Number.isInteger` — either
// of which could fast-forward the ref WITHOUT a genuine GitHub proof. A present count must be a real,
// non-negative SAFE integer number; anything else throws so the self-heal escalates rather than heals.
test("compareCommits: rejects a string-coerced count (throws, never a spurious integer proof)", async () => {
  await assertRejects(
    () =>
      withCapturingFetch(
        () => ({ status: 200, body: { status: "ahead", ahead_by: "1", behind_by: 0 } }),
        () => compareCommits("o/r", "base", "head", "tok"),
      ),
    Error,
    "invalid ahead_by",
  );
});

test("compareCommits: rejects a boolean-coerced count", async () => {
  await assertRejects(
    () =>
      withCapturingFetch(
        () => ({ status: 200, body: { status: "ahead", ahead_by: 1, behind_by: true } }),
        () => compareCommits("o/r", "base", "head", "tok"),
      ),
    Error,
    "invalid behind_by",
  );
});

test("compareCommits: rejects an unsafe-magnitude integer count (passes Number.isInteger but is not a safe integer)", async () => {
  await assertRejects(
    () =>
      withCapturingFetch(
        () => ({ status: 200, body: { status: "ahead", ahead_by: 1e21, behind_by: 0 } }),
        () => compareCommits("o/r", "base", "head", "tok"),
      ),
    Error,
    "invalid ahead_by",
  );
});

test("compareCommits: rejects a negative count", async () => {
  await assertRejects(
    () =>
      withCapturingFetch(
        () => ({ status: 200, body: { status: "ahead", ahead_by: -3, behind_by: 0 } }),
        () => compareCommits("o/r", "base", "head", "tok"),
      ),
    Error,
    "invalid ahead_by",
  );
});

test("compareCommits: no token → null (idle transport, never a throw)", async () => {
  const cmp = await withCapturingFetch(
    () => {
      throw new Error("fetch must not be called without a token");
    },
    () => compareCommits("o/r", "base", "head", ""),
  );
  assertEquals(cmp, null);
});

test("compareCommits: a non-2xx transport response throws (an outage is not a silent 'diverged')", async () => {
  await assertRejects(
    () =>
      withCapturingFetch(
        () => ({ status: 500, statusText: "Server Error", body: {} }),
        () => compareCommits("o/r", "base", "head", "tok"),
      ),
    Error,
    "500",
  );
});

test("updateBranchRef: a successful fast-forward PATCHes force:false and returns true", async () => {
  let seen: { path: string; method: string; body: unknown } | undefined;
  const moved = await withCapturingFetch(
    (req) => {
      seen = req;
      return { status: 200, body: { ref: "refs/heads/feat/x", object: { sha: "deadbeef" } } };
    },
    () => updateBranchRef("o/r", "feat/x", "deadbeef", "tok"),
  );
  assertEquals(moved, true);
  assertEquals(seen?.method, "PATCH", "the ref move is a PATCH");
  assertEquals(seen?.path, "o/r/git/refs/heads/feat/x", "targeting the head ref");
  // The whole point of the self-heal transport: it NEVER force-updates — GitHub must be free to
  // refuse a non-fast-forward. A regression flipping this to force:true would rewrite history.
  assertEquals(seen?.body, { sha: "deadbeef", force: false });
});

test("updateBranchRef: GitHub's 422 non-fast-forward refusal returns false, never throws", async () => {
  const moved = await withCapturingFetch(
    () => ({ status: 422, statusText: "Unprocessable Entity", body: { message: "Update is not a fast forward" } }),
    () => updateBranchRef("o/r", "feat/x", "deadbeef", "tok"),
  );
  assertEquals(moved, false, "a refused non-fast-forward is a safe false (→ the caller escalates)");
});

test("updateBranchRef: a non-422 transport error throws (a real outage is not a silent refusal)", async () => {
  await assertRejects(
    () =>
      withCapturingFetch(
        () => ({ status: 500, statusText: "Server Error", body: { message: "boom" } }),
        () => updateBranchRef("o/r", "feat/x", "deadbeef", "tok"),
      ),
    Error,
    "500",
  );
});

test("updateBranchRef: no token in token mode throws (no usable transport to move the ref)", async () => {
  await assertRejects(
    () =>
      withCapturingFetch(
        () => {
          throw new Error("fetch must not be called without a token");
        },
        () => updateBranchRef("o/r", "feat/x", "deadbeef", ""),
      ),
    Error,
    "no GitHub transport available",
  );
});

// ── updateBranchRef compare-and-swap (Copilot review on #819) ────────────────
// When `expectedSha` is given the move is a CAS on the ref's prior value: read the ref right before
// the PATCH and refuse unless it still equals the validated base, so a head advanced/replaced by a
// concurrent (superseded) run after the caller's fast-forward proof is never PATCHed.
test("updateBranchRef: CAS advances when the ref still equals expectedSha (reads then PATCHes)", async () => {
  const seen: string[] = [];
  const moved = await withCapturingFetch(
    (req) => {
      seen.push(`${req.method} ${req.path}`);
      if (req.method === "GET") return { status: 200, body: { object: { sha: "basebase" } } };
      return { status: 200, body: { ref: "refs/heads/feat/x", object: { sha: "deadbeef" } } };
    },
    () => updateBranchRef("o/r", "feat/x", "deadbeef", "tok", "basebase"),
  );
  assertEquals(moved, true, "the ref still pointed at the validated base, so the fast-forward applied");
  assertEquals(
    seen,
    ["GET o/r/git/ref/heads/feat/x", "PATCH o/r/git/refs/heads/feat/x"],
    "the CAS reads the ref before mutating it",
  );
});

test("updateBranchRef: CAS refuses (false, no PATCH) when the ref has moved off expectedSha", async () => {
  const methods: string[] = [];
  const moved = await withCapturingFetch(
    (req) => {
      methods.push(req.method);
      if (req.method === "GET") return { status: 200, body: { object: { sha: "movedmoved" } } };
      throw new Error("must not PATCH once the compare-and-swap has lost");
    },
    () => updateBranchRef("o/r", "feat/x", "deadbeef", "tok", "basebase"),
  );
  assertEquals(moved, false, "a ref moved off the validated base refuses the move (→ the caller escalates)");
  assertEquals(methods, ["GET"], "a lost CAS never issues the PATCH");
});

test("updateBranchRef: CAS refuses (false) when the ref is absent/unreadable (null)", async () => {
  const moved = await withCapturingFetch(
    (req) => {
      if (req.method === "GET") return { status: 404, statusText: "Not Found", body: { message: "Not Found" } };
      throw new Error("must not PATCH when the base ref is gone");
    },
    () => updateBranchRef("o/r", "feat/x", "deadbeef", "tok", "basebase"),
  );
  assertEquals(moved, false, "a deleted/unreadable base ref is not the validated state, so the move is refused");
});

// ── Mergify queue awaiting its enqueue comment is ready, not a "required review" (issue #951) ─────
//
// A `mergify-queue` repo (nano-bpm) reports a converged, green PR with Mergify's own check sitting at
// NEUTRAL ("not queued yet") and GitHub may still report the merge BLOCKED on it. That is the PR
// waiting for the declared land step (`@mergifyio queue`), not a human review requirement — so the
// classifier must say `ready` (→ attempt-merge posts the queue comment), never `waiting` (→ stall
// budget → the misleading "likely a required review approval" escalation).
const MERGIFY_PROTOCOL = protocolWith({
  land: { method: "mergify-queue", comment: "@mergifyio queue" },
  requiredChecks: reqChecks("build"),
  waitForChecks: true,
});
const MERGIFY_ROLLUP = [
  { name: "build", conclusion: "SUCCESS" },
  { name: "Mergify Merge Queue", conclusion: "NEUTRAL" },
];

for (const status of ["BLOCKED", "CLEAN"]) {
  test(`classifyMergeability: ${status} + NEUTRAL Mergify queue check + mergify-queue land → ready (#951)`, () => {
    const s = mergePrState({ mergeStateStatus: status, unresolvedThreads: 0, rollup: MERGIFY_ROLLUP });
    assertEquals(classifyMergeability(s, MERGIFY_PROTOCOL), "ready");
  });
}

test("classifyMergeability: BLOCKED + NEUTRAL Mergify check on a gh-merge repo still waits (#951)", () => {
  const s = mergePrState({ mergeStateStatus: "BLOCKED", unresolvedThreads: 0, rollup: MERGIFY_ROLLUP });
  assertEquals(classifyMergeability(s, protocolWith({ requiredChecks: reqChecks("build") })), "waiting");
});

test("classifyMergeability: BLOCKED mergify-queue repo with NO Mergify queue check still waits (#951)", () => {
  const s = mergePrState({
    mergeStateStatus: "BLOCKED",
    unresolvedThreads: 0,
    rollup: [{ name: "build", conclusion: "SUCCESS" }],
  });
  assertEquals(classifyMergeability(s, MERGIFY_PROTOCOL), "waiting");
});

test("classifyMergeability: BLOCKED mergify-queue repo with another NEUTRAL check still waits (#951)", () => {
  const s = mergePrState({
    mergeStateStatus: "BLOCKED",
    unresolvedThreads: 0,
    rollup: [...MERGIFY_ROLLUP, { name: "lint", conclusion: "NEUTRAL" }],
  });
  assertEquals(classifyMergeability(s, MERGIFY_PROTOCOL), "waiting");
});

test("copilotWorkStartedSince: only a copilot_work_started at/after the request counts (#951)", () => {
  const since = "2026-11-11T10:00:00Z";
  assertEquals(copilotWorkStartedSince([{ event: "review_requested", created_at: "2026-11-11T10:00:05Z" }], since), false);
  assertEquals(copilotWorkStartedSince([{ event: "copilot_work_started", created_at: "2026-11-11T09:59:00Z" }], since), false);
  assertEquals(copilotWorkStartedSince([{ event: "copilot_work_started", created_at: "2026-11-11T10:00:30Z" }], since), true);
});

test("copilotWorkStartedSince: a start in the SAME second as a ms-precise request counts (#951)", () => {
  const since = "2026-11-11T10:00:00.750Z";
  assertEquals(copilotWorkStartedSince([{ event: "copilot_work_started", created_at: "2026-11-11T10:00:00Z" }], since), true);
  assertEquals(copilotWorkStartedSince([{ event: "copilot_work_started", created_at: "2026-11-11T09:59:59Z" }], since), false);
});

test("hasCopilotWorkStarted (token): paginates the timeline; a start on page 2 counts (#951)", async () => {
  const pages = [
    Array.from({ length: 100 }, () => ({ event: "commented", created_at: "2026-11-11T10:00:01Z" })),
    [{ event: "copilot_work_started", created_at: "2026-11-11T10:00:02Z" }],
  ];
  const requests: string[] = [];
  // biome-ignore lint/plugin: test stub shares the review-page fetch shape
  const got = await withTokenFetch(reviewFetch(pages as unknown as GhReview[][], requests) as typeof fetch, () =>
    hasCopilotWorkStarted("o/r", 1, "t", "2026-11-11T10:00:00Z"),
  );
  assertEquals(got, true);
  assertEquals(requests.length, 2);
});

test("hasCopilotWorkStarted (token): a failed later page is UNKNOWN (null), not false (#951)", async () => {
  const fetchImpl = (url: string | URL | Request): Promise<Response> => {
    const page = Number(new URL(String(url)).searchParams.get("page") ?? "1");
    if (page === 1) {
      const headers = new Headers({ link: '<https://api.github.com/x?page=2>; rel="next"' });
      return Promise.resolve(new Response(JSON.stringify([{ event: "commented" }]), { status: 200, headers }));
    }
    return Promise.resolve(new Response("boom", { status: 502 }));
  };
  const got = await withTokenFetch(fetchImpl as typeof fetch, () => hasCopilotWorkStarted("o/r", 1, "t", "2026-11-11T10:00:00Z"));
  assertEquals(got, null);
});

// Issue #951 review: the verification caller has a fixed deadline, so the read must carry an abort
// signal bounded by the remaining budget — a stalled read must not run unbounded and starve the
// BPMN review-wait timer. Assert the token path passes a (timed) AbortSignal to fetch.
test("hasCopilotWorkStarted (token): a timeout budget attaches an abort signal to the read (#951)", async () => {
  let sawSignal: AbortSignal | undefined;
  const fetchImpl = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    sawSignal = init?.signal ?? undefined;
    return Promise.resolve(new Response(JSON.stringify([{ event: "copilot_work_started", created_at: "2026-11-11T10:00:02Z" }]), { status: 200 }));
  };
  const got = await withTokenFetch(fetchImpl as typeof fetch, () =>
    hasCopilotWorkStarted("o/r", 1, "t", "2026-11-11T10:00:00Z", { timeoutMs: 5_000 }),
  );
  assertEquals(got, true);
  assertEquals(sawSignal instanceof AbortSignal, true);
  assertEquals(sawSignal?.aborted, false);
});

test("hasCopilotWorkStarted (token): ONE abort signal bounds every page of the walk (#951)", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  const fetchImpl = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    signals.push(init?.signal);
    const more = signals.length < 3;
    return Promise.resolve(
      new Response(JSON.stringify([{ event: "commented", created_at: "2026-11-11T10:00:02Z" }]), {
        status: 200,
        headers: more ? { link: '<https://api.github.com/x?page=2>; rel="next"' } : {},
      }),
    );
  };
  await withTokenFetch(fetchImpl as typeof fetch, () =>
    hasCopilotWorkStarted("o/r", 1, "t", "2026-11-11T10:00:00Z", { timeoutMs: 5_000 }),
  );
  assertEquals(signals.length, 3);
  assert(signals[0] instanceof AbortSignal);
  assert(signals.every((s) => s === signals[0]), "every page must share the one budget signal");
});

test("hasCopilotWorkStarted (token): an aborted (timed-out) read is UNKNOWN (null), not false (#951)", async () => {
  const fetchImpl = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    // Simulate a read that exceeds the budget: reject with the abort reason.
    return Promise.reject(init?.signal?.reason ?? new Error("aborted"));
  };
  const got = await withTokenFetch(fetchImpl as typeof fetch, () =>
    hasCopilotWorkStarted("o/r", 1, "t", "2026-11-11T10:00:00Z", { timeoutMs: 1 }),
  );
  assertEquals(got, null);
});

test("CHECK_EVENTS_QUERY is brace-balanced (a malformed query leaves the rollup event-less, PR #957)", async () => {
  const { CHECK_EVENTS_QUERY } = await import("./github.ts");
  let depth = 0;
  for (const ch of CHECK_EVENTS_QUERY) {
    if (ch === "{") depth++;
    if (ch === "}") depth--;
    if (depth < 0) throw new Error("closing brace without a matching opening brace");
  }
  assertEquals(depth, 0);
  for (const p of ["(", "["]) {
    const close = p === "(" ? ")" : "]";
    assertEquals(CHECK_EVENTS_QUERY.split(p).length, CHECK_EVENTS_QUERY.split(close).length);
  }
});

test("outstandingRequiredChecks: absent required counts, optional pending does not; unknown protocol falls back", () => {
  const s = { failingChecks: 0, presentCheckNames: ["lint", "opt"], pendingCheckNames: ["opt"], checkGateConclusions: { lint: ["SUCCESS"], opt: [""] } };
  const protocol = protocolWith({ requiredChecks: reqChecks("build", "lint") });
  assertEquals(outstandingRequiredChecks(s, protocol), ["build"]);
  assertEquals(outstandingRequiredChecks(s), ["opt"]);
});

// Issue #896: the eligible-issue limit must not be cut off by a raw page cap — 1,200 ineligible newer
// issues (12 full pages) must not starve an older eligible one on page 13.
test("listOpenIssues: paginates past ineligible pages until the eligible limit or exhaustion", async () => {
  let calls = 0;
  const stub = ((url: string | URL | Request) => {
    calls++;
    const page = Number(new URL(String(url)).searchParams.get("page"));
    const rows =
      page <= 12
        ? Array.from({ length: 100 }, (_, i) => ({ number: page * 1000 + i, title: "t", labels: [{ name: "bug" }] }))
        : [{ number: 7, title: "old", labels: [] }];
    return Promise.resolve(new Response(JSON.stringify(rows), { status: 200 }));
  }) as typeof fetch;
  const got = await withTitleFetch(stub, "t0ken", () => listOpenIssues("owner/repo", 5, "t0ken", (i) => i.labels.length === 0));
  assertEquals(got?.map((i) => i.number), [7]);
  assertEquals(calls, 13);
});

// Issue #896 (round 5): the exported reader enforces its documented limit itself — it stops reading
// at `limit` eligible issues instead of returning a whole page and relying on downstream slicing.
test("listOpenIssues: returns at most `limit` issues and stops fetching once reached", async () => {
  let calls = 0;
  const stub = ((url: string | URL | Request) => {
    calls++;
    const page = Number(new URL(String(url)).searchParams.get("page"));
    const rows = Array.from({ length: 100 }, (_, i) => ({ number: page * 1000 + i, title: "t", labels: [] }));
    return Promise.resolve(new Response(JSON.stringify(rows), { status: 200 }));
  }) as typeof fetch;
  const got = await withTitleFetch(stub, "t0ken", () => listOpenIssues("owner/repo", 3, "t0ken"));
  assertEquals(got?.map((i) => i.number), [1000, 1001, 1002]);
  assertEquals(calls, 1);
  const big = await withTitleFetch(stub, "t0ken", () => listOpenIssues("owner/repo", 150, "t0ken"));
  assertEquals(big?.length, 150);
  assertEquals(await withTitleFetch(stub, "t0ken", () => listOpenIssues("owner/repo", 0, "t0ken")), []);
  await assertRejects(() => listOpenIssues("owner/repo", -1, "t0ken"));
});

test("#1222 review: restMergeView rejects every inconsistent REST merge read (shared by fetchPrState + confirmMergedOnGitHub)", () => {
  // merged:true on a non-closed PR → unknown, never a confirmation.
  assertEquals(restMergeView({ merged: true, state: "open", merged_at: "2026-12-01T00:00:00Z" }), null);
  // merged:true without merged_at → unknown.
  assertEquals(restMergeView({ merged: true, state: "closed", merged_at: null }), null);
  // merged_at on an unmerged closed/open PR → unknown.
  assertEquals(restMergeView({ merged: false, state: "closed", merged_at: "2026-12-01T00:00:00Z" }), null);
  assertEquals(restMergeView({ merged: false, state: "open", merged_at: "2026-12-01T00:00:00Z" }), null);
  // Consistent reads pass through.
  assertEquals(restMergeView({ merged: true, state: "closed", merged_at: "2026-12-01T00:00:00Z" }), { state: "MERGED", mergedAt: "2026-12-01T00:00:00Z" });
  assertEquals(restMergeView({ merged: false, state: "open", merged_at: null }), { state: "open", mergedAt: null });
});

test("fetchIssueTitle: a hung REST read is aborted at its deadline and yields null (issue #1259 review)", async () => {
  const stub = ((_u: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_res, rej) => {
      init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
    })) as typeof fetch;
  const title = await withTitleFetch(stub, "t0ken", () => fetchIssueTitle("owner/repo", 7, "t0ken", 50));
  assertEquals(title, null);
});

// PR #1314 review: a PARTIAL GraphQL response (`errors` alongside data with a nulled
// `autoMergeRequest`) must never read as "no auto-merge armed" — fail closed on any `errors`,
// for the lookup AND for the disable mutation.
function graphqlSeq(responses: unknown[], seen: string[]): typeof fetch {
  let i = 0;
  return ((_url: string | URL | Request, init?: RequestInit) => {
    seen.push(String(init?.body ?? ""));
    const body = responses[Math.min(i++, responses.length - 1)];
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }) as typeof fetch;
}
const prData = (armed: boolean) => ({
  data: { repository: { pullRequest: { id: "PR_1", autoMergeRequest: armed ? { enabledAt: "t" } : null } } },
});
const errs = { errors: [{ message: "field failed" }] };

test("cancelPendingAutoMerge: a partial lookup with errors and null autoMergeRequest fails closed", async () => {
  const seen: string[] = [];
  const r = await withTokenFetch(graphqlSeq([{ ...prData(false), ...errs }], seen), () =>
    cancelPendingAutoMerge("o/r", 1, "tok"),
  );
  assertEquals(r, false);
  assertEquals(seen.length, 1);
});

test("cancelPendingAutoMerge: a disable mutation answered with errors fails closed", async () => {
  const seen: string[] = [];
  const r = await withTokenFetch(graphqlSeq([prData(true), { data: null, ...errs }, prData(false)], seen), () =>
    cancelPendingAutoMerge("o/r", 1, "tok"),
  );
  assertEquals(r, false);
  assertEquals(seen.length, 2);
});

test("cancelPendingAutoMerge: a partial confirming re-read with errors fails closed", async () => {
  const seen: string[] = [];
  const r = await withTokenFetch(
    graphqlSeq([prData(true), { data: { disablePullRequestAutoMerge: { clientMutationId: null } } }, { ...prData(false), ...errs }], seen),
    () => cancelPendingAutoMerge("o/r", 1, "tok"),
  );
  assertEquals(r, false);
});

test("cancelPendingAutoMerge: clean disable then clean unarmed re-read resolves true", async () => {
  const seen: string[] = [];
  const r = await withTokenFetch(
    graphqlSeq([prData(true), { data: { disablePullRequestAutoMerge: { clientMutationId: null } } }, prData(false)], seen),
    () => cancelPendingAutoMerge("o/r", 1, "tok"),
  );
  assertEquals(r, true);
});

// Issue #1140 operator decision: an expired native reservation is reclaimed only when GitHub
// VERIFIABLY reports no armed auto-merge and no merge-queue entry.
const armData = (armed: boolean, queue: unknown) => ({
  data: { repository: { pullRequest: { id: "PR_1", autoMergeRequest: armed ? { enabledAt: "t" } : null, mergeQueueEntry: queue } } },
});
test("nativeMergeArmed: armed auto-merge, queued, neither, omitted queue field, errors", async () => {
  const run = (body: unknown) => withTokenFetch(graphqlSeq([body], []), () => nativeMergeArmed("o/r", 1, "tok"));
  assertEquals(await run(armData(true, null)), true);
  assertEquals(await run(armData(false, { id: "Q" })), true);
  assertEquals(await run(armData(false, null)), false);
  assertEquals(await run(prData(false)), null); // omitted mergeQueueEntry is not a verified absence
  assertEquals(await run({ ...armData(false, null), ...errs }), null);
});

// PR #1314 review: the draft-hold timeline read runs inside pollMerges, so an unbounded read would
// stall the self-scheduling poll loop. It must carry an abort signal, and a stalled/aborted read must
// return null (callers fail CLOSED — the draft stays held) rather than hang.
test("fetchDraftHold (token): the read carries an abort signal and an aborted read fails closed to null", async () => {
  let sawSignal: AbortSignal | undefined;
  const fetchImpl = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    sawSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  };
  const got = await withTokenFetch(fetchImpl as typeof fetch, () => fetchDraftHold("o/r", 1, "t", 20));
  assertEquals(sawSignal instanceof AbortSignal, true);
  assertEquals(got, null);
});

test("PR #1396: a newer green same-named run from another app does not hide the required app's red run", async () => {
  const { checkGateApps, githubRequiredChecksVerdict } = await import("./github.ts");
  const rollup = [
    { name: "build", conclusion: "FAILURE", completedAt: "2026-01-01T00:00:00Z", appId: 123 },
    { name: "build", conclusion: "SUCCESS", completedAt: "2026-01-01T01:00:00Z", appId: 999 },
  ];
  const s = { failingChecks: 1, checkGateConclusions: checkGateConclusions(rollup), checkGateApps: checkGateApps(rollup) };
  assertEquals(githubRequiredChecksVerdict(s, [{ name: "build", appId: 123 }]), "blocked");
  // Same app reruns still collapse to the newest run (#348 semantics preserved).
  const rerun = [
    { name: "build", conclusion: "FAILURE", completedAt: "2026-01-01T00:00:00Z", appId: 123 },
    { name: "build", conclusion: "SUCCESS", completedAt: "2026-01-01T01:00:00Z", appId: 123 },
  ];
  const s2 = { failingChecks: 0, checkGateConclusions: checkGateConclusions(rerun), checkGateApps: checkGateApps(rerun) };
  assertEquals(githubRequiredChecksVerdict(s2, [{ name: "build", appId: 123 }]), "pass");
});

// PR #1396: policy reads are awaited by the poll loop, so a hung request OR a stalled body must
// time out to `null` rather than block the pass forever.
function abortable(init: RequestInit | undefined, settle: () => Promise<Response>): Promise<Response> {
  const signal = init?.signal;
  return new Promise((resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    settle().then(resolve, reject);
  });
}
test("readGithubJson: a hung request times out to null", async () => {
  const hung = ((_u: string | URL | Request, init?: RequestInit) => abortable(init, () => new Promise<Response>(() => {}))) as typeof fetch;
  assertEquals(await withTokenFetch(hung, () => readGithubJson("repos/o/r/hang-req", "t", 50)), null);
});
test("readGithubJson: a stalled response body times out to null", async () => {
  const stalled = ((_u: string | URL | Request, init?: RequestInit) => {
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("["));
        init?.signal?.addEventListener("abort", () => c.error(init.signal?.reason), { once: true });
      },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
  }) as typeof fetch;
  assertEquals(await withTokenFetch(stalled, () => readGithubJson("repos/o/r/hang-body", "t", 50)), null);
});

// PR #1515 review: the merge worker's default draft read must carry the CALLER's cancellation down
// to the transport, so an abandoned bounded read does not keep running after the lock is released.
test("fetchIsDraft (token): a caller abort cancels the in-flight request and fails closed to null", async () => {
  let aborted = false;
  const fetchImpl = (_url: string | URL | Request, init?: RequestInit): Promise<Response> =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      });
    });
  const ctl = new AbortController();
  const pending = withTokenFetch(fetchImpl as typeof fetch, () => fetchIsDraft("o/r", 1, "t", 60_000, ctl.signal));
  setTimeout(() => ctl.abort(), 5);
  assertEquals(await pending, null);
  assertEquals(aborted, true);
});

test("fetchIsDraft (token): reads the REST draft flag; a non-object or HTTP error is unreadable (null)", async () => {
  const run = (body: unknown, status = 200) =>
    withTokenFetch((() => Promise.resolve(new Response(JSON.stringify(body), { status }))) as typeof fetch, () => fetchIsDraft("o/r", 1, "t"));
  assertEquals(await run({ draft: true }), true);
  assertEquals(await run({ draft: false }), false);
  assertEquals(await run(null), null);
  assertEquals(await run({ draft: false }, 500), null);
});

// Issue #1743 / PR #1744 review: the merge worker's production draft reader must preserve the CAUSE of
// an unreadable flag, so retry exhaustion reports it instead of "the read returned no value".
test("fetchIsDraftOrThrow (token): an HTTP error or non-object throws with the cause; retry exhaustion reports it", async () => {
  const run = (body: unknown, status = 200) =>
    withTokenFetch((() => Promise.resolve(new Response(JSON.stringify(body), { status }))) as typeof fetch, () => fetchIsDraftOrThrow("o/r", 1, "t"));
  assertEquals(await run({ draft: true }), true);
  await assertRejects(() => run({ draft: false }, 502), Error, "HTTP 502");
  await assertRejects(() => run(null), Error, "non-object");
  await assertRejects(
    () => withTokenFetch((() => Promise.reject(new Error("ECONNRESET"))) as typeof fetch, () => fetchIsDraftOrThrow("o/r", 1, "t")),
    Error,
    "ECONNRESET",
  );
  const { readDraftStateWithRetry } = await import("../workers/merge/worker.ts");
  const r = await withTokenFetch((() => Promise.resolve(new Response("{}", { status: 503 }))) as typeof fetch, () =>
    readDraftStateWithRetry((signal) => fetchIsDraftOrThrow("o/r", 1, "t", 60_000, signal), 60_000, { maxAttempts: 2, baseDelayMs: 0, totalBudgetMs: 60_000, sleep: async () => {} }),
  );
  assertEquals(r.value, null);
  assertEquals(r.attempts, 2);
  assertStringIncludes(r.error, "HTTP 503");
});

// PR #1744 review: a 200 REST response with a missing / non-boolean `draft` is UNREADABLE, never "not draft".
test("fetchIsDraftOrThrow (token): a flag-less or non-boolean draft field throws instead of reading as not-draft", async () => {
  const run = (body: unknown) =>
    withTokenFetch((() => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))) as typeof fetch, () => fetchIsDraftOrThrow("o/r", 1, "t"));
  assertEquals(await run({ draft: false }), false);
  for (const body of [{}, { draft: null }, { draft: "false" }, { draft: 0 }]) await assertRejects(() => run(body), Error, "no draft flag");
});

// PR #1744 review: an enclosing deadline bounds the draft retry loop — no read starts after it, and an
// in-flight read is aborted at it.
test("readDraftStateWithRetry: an enclosing deadlineAt stops further attempts and aborts the active read", async () => {
  const { readDraftStateWithRetry } = await import("../workers/merge/worker.ts");
  let calls = 0;
  const expired = await readDraftStateWithRetry(async () => { calls++; return true; }, 60_000, { deadlineAt: Date.now() - 1 });
  assertEquals(expired.value, null);
  assertEquals(calls, 0);
  assertStringIncludes(expired.error, "enclosing time budget");
  let aborted = false;
  const r = await readDraftStateWithRetry(
    (signal) => new Promise<boolean | null>((resolve) => signal.addEventListener("abort", () => { aborted = true; resolve(null); })),
    60_000,
    { maxAttempts: 5, baseDelayMs: 0, totalBudgetMs: 60_000, deadlineAt: Date.now() + 30, sleep: async () => {} },
  );
  assertEquals(r.value, null);
  assertEquals(aborted, true);
  assertEquals(r.attempts < 5, true);
});

test("logExcerpt keeps the error-bearing tail of a job log without timestamps (issue #1391)", () => {
  const log = "2026-12-17T08:56:01.1234567Z ##[group]Run x\n2026-12-17T08:56:02.1Z ok line\n2026-12-17T08:56:03.1Z error: duplicate migration prefix 175\n";
  assertEquals(logExcerpt(log, 25, 0), "error: duplicate migration prefix 175");
});

test("logExcerpt keeps the multiline check-migrations diagnostic incl. the colliding filenames (issue #1391)", () => {
  const log = [
    "2026-12-17T08:56:01.1Z > check:migrations",
    "2026-12-17T08:56:02.1Z check-migrations: db/migrations failed its merge-safety checks:",
    "2026-12-17T08:56:02.2Z   prefix 175 is used by 2 files: 175_a.sql, 175_b.sql — two migrations cannot share an apply-order slot.",
    "2026-12-17T08:56:03.1Z ##[error]Process completed with exit code 1.",
  ].join("\n");
  const got = logExcerpt(log);
  assertEquals(got.includes("175_a.sql, 175_b.sql"), true);
  assertEquals(got.includes("> check:migrations"), false);
});

test("fetchMergeGroupFailures pages past 100 unrelated runs and counts timed_out (PR #1395 review)", async () => {
  const urls: string[] = [];
  const other = Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, head_branch: `gh-readonly-queue/main/pr-9-${i}`, created_at: "2026-01-02T00:00:00Z", conclusion: "failure" }));
  const ours = { id: 7, workflow_id: 42, head_branch: "gh-readonly-queue/main/pr-5-abc", created_at: "2026-01-02T00:00:00Z", conclusion: "timed_out" };
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes("/actions/runs?")) return json({ workflow_runs: url.includes("page=1&") ? other : [ours] });
    if (url.includes("/runs/7/jobs")) return json({ jobs: [{ id: 70, name: "e2e", conclusion: "timed_out" }, { id: 71, name: "lint", conclusion: "success" }] });
    return new Response("", { status: 200 });
  }) as typeof fetch;
  const got = await withTokenFetch(impl, () => fetchMergeGroupFailures("o/r", 5, "2026-01-01T00:00:00Z", "t"));
  assertEquals(got?.group, "gh-readonly-queue/main/pr-5-abc");
  assertEquals(got?.failures.map((f) => f.name), ["e2e"]);
  assertEquals(got?.failures[0]?.workflowId, "42", "the failing workflow is carried for trial-merge matching (PR #1541 review)");
  assert(urls[0].includes("created=%3E%3D2026-01-01T00%3A00%3A00.000Z"), "bounded to the enqueue time");
  assertEquals(isMergeGroupFailureConclusion("cancelled"), false);
});

test("PR #1396: the snapshot path (parseSnapshot → prStateFromSnapshot) carries app ids into checkGateApps", async () => {
  const { githubRequiredChecksVerdict, prStateFromSnapshot } = await import("./github.ts");
  const { parseSnapshot, PR_SNAPSHOT_FIELDS } = await import("./prSnapshot.ts");
  assertStringIncludes(PR_SNAPSHOT_FIELDS, "app{databaseId}");
  const run = (conclusion: string, completedAt: string, app: number) => ({
    __typename: "CheckRun", databaseId: app, name: "build", status: "COMPLETED", conclusion, completedAt, checkSuite: { app: { databaseId: app }, workflowRun: null },
  });
  const pr = {
    number: 1, state: "OPEN", mergedAt: null, isDraft: false, headRefOid: "abc", baseRefName: "main", mergeStateStatus: "UNSTABLE",
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [run("FAILURE", "2026-01-01T00:00:00Z", 123), run("SUCCESS", "2026-01-01T01:00:00Z", 999)] } } } }] },
  };
  const snap = parseSnapshot("o/r", 1, pr, Date.now());
  const s = await prStateFromSnapshot(snap, "t");
  assert(s !== null);
  assertEquals(s.checkGateApps?.build?.slice().sort(), [123, 999]);
  assertEquals(githubRequiredChecksVerdict(s, [{ name: "build", appId: 123 }]), "blocked");
});

test("PR #1396: a required check concluding STALE counts as failing, so the merge loop routes to fix-ci", () => {
  const rollup = [{ name: "build", conclusion: "STALE", status: "COMPLETED", completedAt: "2026-12-19T00:00:00Z" }];
  const names = failingCheckNames(rollup);
  assertEquals(names, ["build"], "STALE is a hard (non-passing) conclusion");
  const s = prState({ mergeStateStatus: "BLOCKED", failingChecks: names.length, failingCheckNames: names, unresolvedThreads: 0 });
  assertEquals(classifyBlockedCause(s), "checks");
  assertEquals(classifyMergeability(s), "blocked");
});

// PR #1541 review: the live trial-merge adapter (API parsing + evidence wiring), transport-stubbed.
function trialFetch(opts: { head?: string; mergeable?: boolean | null; runs?: unknown[]; runsTotal?: number; jobs?: Record<string, unknown[]>; jobsTotal?: number }, urls: string[] = []) {
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
  const runs = opts.runs ?? [];
  return (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (/\/pulls\/5$/.test(url)) return json({ mergeable: opts.mergeable === undefined ? true : opts.mergeable, head: { sha: opts.head ?? "h" }, base: { ref: "main", sha: "b" } });
    if (url.includes("/commits/main")) return json({ sha: "b", commit: { committer: { date: "2026-12-18T10:00:00Z" } } });
    if (url.includes("/actions/runs?")) return json({ total_count: opts.runsTotal ?? runs.length, workflow_runs: runs });
    const m = /\/runs\/(\w+)\/jobs/.exec(url);
    if (m) {
      const jobs = opts.jobs?.[m[1]] ?? [];
      return json({ total_count: opts.jobsTotal ?? jobs.length, jobs });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
}
const trialRun = (id: number, workflow_id: number, prNumber = 5, head = "h", base = "b", status = "completed") => ({
  id,
  workflow_id,
  status,
  created_at: "2026-12-18T10:05:00Z",
  pull_requests: [{ number: prNumber, head: { sha: head }, base: { sha: base } }],
});
const okJob = (name: string, conclusion = "success") => ({ name, status: "completed", conclusion });
const testCheck = [{ name: "test", workflowId: "42" }];

test("fetchTrialMergeAlone: a green run of the failing workflow for this PR at head+base is clean", async () => {
  const urls: string[] = [];
  const got = await withTokenFetch(trialFetch({ runs: [trialRun(1, 42)], jobs: { "1": [okJob("test")] } }, urls), () => fetchTrialMergeAlone("o/r", 5, testCheck, "h", "t"));
  assertEquals(got, "clean");
  assert(urls.some((u) => u.includes("head_sha=h")), "runs are filtered by the PR head");
});

test("fetchTrialMergeAlone: a PR head that moved past the eviction's head yields no verdict", async () => {
  const got = await withTokenFetch(trialFetch({ head: "h2", runs: [trialRun(1, 42, 5, "h2")], jobs: { "1": [okJob("test")] } }), () => fetchTrialMergeAlone("o/r", 5, testCheck, "h", "t"));
  assertEquals(got, null);
});

test("fetchTrialMergeAlone: runs of another PR, head, or base are no evidence", async () => {
  for (const run of [trialRun(1, 42, 6), trialRun(1, 42, 5, "x"), trialRun(1, 42, 5, "h", "old")]) {
    const got = await withTokenFetch(trialFetch({ runs: [run], jobs: { "1": [okJob("test")] } }), () => fetchTrialMergeAlone("o/r", 5, testCheck, "h", "t"));
    assertEquals(got, null);
  }
});

test("fetchTrialMergeAlone: a green same-named job of another workflow never clears the failing one", async () => {
  const got = await withTokenFetch(trialFetch({ runs: [trialRun(1, 99)], jobs: { "1": [okJob("test")] } }), () => fetchTrialMergeAlone("o/r", 5, testCheck, "h", "t"));
  assertEquals(got, null);
});

test("fetchTrialMergeAlone: an unfinished latest run withholds the verdict", async () => {
  const got = await withTokenFetch(trialFetch({ runs: [trialRun(1, 42), { ...trialRun(2, 42, 5, "h", "b", "queued"), created_at: "2026-12-18T10:09:00Z" }], jobs: { "1": [okJob("test")] } }), () =>
    fetchTrialMergeAlone("o/r", 5, testCheck, "h", "t"),
  );
  assertEquals(got, null);
});

test("fetchTrialMergeAlone: an unfinished selected run short-circuits before any jobs read (PR #1541 review)", async () => {
  const urls: string[] = [];
  const got = await withTokenFetch(trialFetch({ runs: [trialRun(1, 42, 5, "h", "b", "in_progress")], jobs: { "1": [okJob("test")] } }, urls), () => fetchTrialMergeAlone("o/r", 5, testCheck, "h", "t"));
  assertEquals(got, null);
  assertEquals(urls.filter((u) => u.includes("/jobs")), [], "no per-run jobs request is spent on a verdict that is already withheld");
});

test("fetchTrialMergeAlone: truncated run or job listings yield no verdict", async () => {
  const runsCut = await withTokenFetch(trialFetch({ runs: [trialRun(1, 42)], runsTotal: 150, jobs: { "1": [okJob("test")] } }), () => fetchTrialMergeAlone("o/r", 5, testCheck, "h", "t"));
  assertEquals(runsCut, null);
  const jobsCut = await withTokenFetch(trialFetch({ runs: [trialRun(1, 42)], jobs: { "1": [okJob("test")] }, jobsTotal: 150 }), () => fetchTrialMergeAlone("o/r", 5, testCheck, "h", "t"));
  assertEquals(jobsCut, null);
  const failed = await withTokenFetch(trialFetch({ runs: [trialRun(1, 42)], jobs: { "1": [okJob("test", "failure")] } }), () => fetchTrialMergeAlone("o/r", 5, testCheck, "h", "t"));
  assertEquals(failed, "suite-failed");
});

test("fetchTrialMergeAlone: a confirmed conflict is attributed before (and regardless of) the CI reads", async () => {
  const urls: string[] = [];
  // A truncated run listing would otherwise yield null and leave the conflict unattributed.
  const got = await withTokenFetch(trialFetch({ mergeable: false, runs: [trialRun(1, 42)], runsTotal: 150 }, urls), () => fetchTrialMergeAlone("o/r", 5, testCheck, "h", "t"));
  assertEquals(got, "merge-conflict");
  assertEquals(urls.some((u) => u.includes("/actions/")), false, "no CI evidence is fetched for a confirmed conflict");
  const moved = await withTokenFetch(trialFetch({ mergeable: false, head: "h2" }), () => fetchTrialMergeAlone("o/r", 5, testCheck, "h", "t"));
  assertEquals(moved, null, "a conflict on a later head is no evidence about the eviction's head");
});

// Issue #1423: the default-branch lookup is awaited on the poll path (fetchGithubRequiredChecks), so
// it must honour a bound — the REST request AND its body read — and never stall the loop.
test("issue #1423: fetchDefaultBranch with timeoutMs settles on a stalled response body", async () => {
  resetDefaultBranchCache();
  const stalled = ((_u: string | URL | Request, init?: RequestInit) => {
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("{"));
        init?.signal?.addEventListener("abort", () => c.error(init.signal?.reason), { once: true });
      },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
  }) as typeof fetch;
  const out = await withTokenFetch(stalled, () => fetchDefaultBranch("o/stall-body", "t", { timeoutMs: 50 }).then(() => "resolved", () => "rejected"));
  assertEquals(out, "rejected");
});
test("issue #1423: fetchDefaultBranch with timeoutMs settles on a hung request", async () => {
  resetDefaultBranchCache();
  const hung = ((_u: string | URL | Request, init?: RequestInit) => abortable(init, () => new Promise<Response>(() => {}))) as typeof fetch;
  const out = await withTokenFetch(hung, () => fetchDefaultBranch("o/stall-req", "t", { timeoutMs: 50 }).then(() => "resolved", () => "rejected"));
  assertEquals(out, "rejected");
});

// Issue #1423: every settled conclusion a blocking verdict rejects must be counted as failing, so a
// red required check routes to fix-ci (failingChecks > 0) instead of escalating with a zero count.
test("issue #1423: every settled non-passing conclusion is a hard failure in both projections", () => {
  for (const conclusion of ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR", "STALE"]) {
    const rollup = [
      { name: "build", conclusion, status: "COMPLETED", event: "pull_request", completedAt: "2026-12-19T00:00:00Z" },
      { name: "build", conclusion: "SUCCESS", status: "COMPLETED", event: "push", completedAt: "2026-12-19T00:00:01Z" },
    ];
    assertEquals(HARD_FAILURE_CONCLUSIONS.has(conclusion), true, conclusion);
    assertEquals(failingCheckNames(rollup), ["build"], conclusion);
    assertEquals(checkConclusions(rollup), { build: conclusion }, `${conclusion} wins over a green sibling gate`);
  }
});

test("fetchMergeGroupFailures reads the failing job's check-run annotations as evidence when its log is empty (issue #1433)", async () => {
  const ours = { id: 7, workflow_id: 42, head_branch: "gh-readonly-queue/main/pr-5-abc", created_at: "2026-01-02T00:00:00Z", conclusion: "failure" };
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes("/actions/runs?")) return json({ workflow_runs: [ours] });
    if (url.includes("/runs/7/jobs")) return json({ jobs: [{ id: 70, name: "test", conclusion: "failure" }] });
    if (url.includes("/check-runs/70/annotations")) {
      return json([{ path: "app/openapiParamExamples.test.ts", start_line: 12, annotation_level: "failure", message: "GET /capacity jobType has no example" }]);
    }
    return new Response("", { status: 200 }); // the job log is (still) empty
  }) as typeof fetch;
  const got = await withTokenFetch(impl, () => fetchMergeGroupFailures("o/r", 5, "2026-01-01T00:00:00Z", "t"));
  assertStringIncludes(got?.failures[0]?.excerpt ?? "", "app/openapiParamExamples.test.ts:12");
});

test("fetchMergeGroupFailures pages annotations so a failure beyond the first page is evidence (issue #1433 review)", async () => {
  const ours = { id: 7, workflow_id: 42, head_branch: "gh-readonly-queue/main/pr-5-abc", created_at: "2026-01-02T00:00:00Z", conclusion: "failure" };
  const warnings = Array.from({ length: 100 }, (_, i) => ({ path: "w.ts", start_line: i, annotation_level: "warning", message: "meh" }));
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes("/actions/runs?")) return json({ workflow_runs: [ours] });
    if (url.includes("/runs/7/jobs")) return json({ jobs: [{ id: 70, name: "test", conclusion: "failure" }] });
    if (url.includes("/check-runs/70/annotations")) {
      return url.includes("page=2") ? json([{ path: "app/b.ts", start_line: 9, annotation_level: "failure", message: "late boom" }]) : json(warnings);
    }
    return new Response("", { status: 200 });
  }) as typeof fetch;
  const got = await withTokenFetch(impl, () => fetchMergeGroupFailures("o/r", 5, "2026-01-01T00:00:00Z", "t"));
  assertStringIncludes(got?.failures[0]?.excerpt ?? "", "app/b.ts:9: late boom");
});

test("fetchMergeGroupFailures reads a completed failing job while a sibling job of the run is still running (issue #1433 review)", async () => {
  const urls: string[] = [];
  const ours = { id: 7, workflow_id: 42, head_branch: "gh-readonly-queue/main/pr-5-abc", created_at: "2026-01-02T00:00:00Z", status: "in_progress", conclusion: null };
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes("/actions/runs?")) return json({ workflow_runs: [ours] });
    if (url.includes("/runs/7/jobs")) return json({ jobs: [{ id: 70, name: "test", conclusion: "failure" }, { id: 71, name: "e2e", conclusion: null }] });
    if (url.includes("/check-runs/70/annotations")) return json([{ path: "app/a.ts", start_line: 3, annotation_level: "failure", message: "boom" }]);
    return new Response("", { status: 200 });
  }) as typeof fetch;
  const got = await withTokenFetch(impl, () => fetchMergeGroupFailures("o/r", 5, "2026-01-01T00:00:00Z", "t"));
  assertEquals(got?.failures.map((f) => f.name), ["test"]);
  assertStringIncludes(got?.failures[0]?.excerpt ?? "", "app/a.ts:3: boom");
  assertEquals(urls[0].includes("status=completed"), false, "active runs are discovered too");
});

test("fetchMergeGroupFailures: an active run with no failed job yet is no evidence (null) (issue #1433 review)", async () => {
  const ours = { id: 7, head_branch: "gh-readonly-queue/main/pr-5-abc", created_at: "2026-01-02T00:00:00Z", status: "in_progress", conclusion: null };
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes("/actions/runs?")) return json({ workflow_runs: [ours] });
    if (url.includes("/runs/7/jobs")) return json({ jobs: [{ id: 71, name: "e2e", conclusion: null }] });
    return new Response("", { status: 200 });
  }) as typeof fetch;
  assertEquals(await withTokenFetch(impl, () => fetchMergeGroupFailures("o/r", 5, "2026-01-01T00:00:00Z", "t")), null);
});

test("annotationExcerpt keeps only failure-level annotations (issue #1433 review)", () => {
  const got = annotationExcerpt(JSON.stringify([
    { path: "app/other.ts", start_line: 1, annotation_level: "warning", message: "unused var" },
    { path: "app/n.ts", start_line: 2, annotation_level: "notice", message: "fyi" },
    { path: "app/x.ts", start_line: 9, annotation_level: "failure", message: "assert failed" },
  ]));
  assertEquals(got, "app/x.ts:9: assert failed");
});

test("annotationExcerpt preserves a multiline failure message's continuation lines (issue #1433 review)", () => {
  const got = annotationExcerpt(JSON.stringify([
    { path: ".github", annotation_level: "failure", message: "check:migrations failed\nprefix 175 is used by: 175_a.sql, 175_b.sql" },
  ]));
  assertStringIncludes(got, "check:migrations failed");
  assertStringIncludes(got, "175_a.sql, 175_b.sql");
});

test("fetchMergeGroupFailures keeps earlier annotation pages when a later page fails (issue #1433 review)", async () => {
  const ours = { id: 7, workflow_id: 42, head_branch: "gh-readonly-queue/main/pr-5-abc", created_at: "2026-01-02T00:00:00Z", status: "completed", conclusion: "failure" };
  const page1 = [{ path: "app/a.ts", start_line: 3, annotation_level: "failure", message: "boom" }, ...Array.from({ length: 99 }, () => ({ path: "x", start_line: 1, annotation_level: "warning", message: "w" }))];
  for (const bad of [new Response("nope", { status: 500 }), new Response("{not json", { status: 200 })]) {
    const impl = (async (input: string | URL | Request) => {
      const url = String(input);
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (url.includes("/actions/runs?")) return json({ workflow_runs: [ours] });
      if (url.includes("/runs/7/jobs")) return json({ jobs: [{ id: 70, name: "test", conclusion: "failure" }] });
      if (url.includes("/check-runs/70/annotations") && url.includes("page=1")) return json(page1);
      if (url.includes("/check-runs/70/annotations")) return bad.clone();
      return new Response("", { status: 200 });
    }) as typeof fetch;
    const got = await withTokenFetch(impl, () => fetchMergeGroupFailures("o/r", 5, "2026-01-01T00:00:00Z", "t"));
    assertStringIncludes(got?.failures[0]?.excerpt ?? "", "app/a.ts:3: boom");
    assertEquals(got?.complete, true);
  }
});

test("fetchMergeGroupFailures marks a group with a still-running job incomplete (issue #1433 review)", async () => {
  const ours = { id: 7, head_branch: "gh-readonly-queue/main/pr-5-abc", created_at: "2026-01-02T00:00:00Z", status: "in_progress", conclusion: null };
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes("/actions/runs?")) return json({ workflow_runs: [ours] });
    if (url.includes("/runs/7/jobs")) return json({ jobs: [{ id: 70, name: "test", conclusion: "failure" }, { id: 71, name: "e2e", conclusion: null }] });
    return new Response("", { status: 200 });
  }) as typeof fetch;
  assertEquals((await withTokenFetch(impl, () => fetchMergeGroupFailures("o/r", 5, "2026-01-01T00:00:00Z", "t")))?.complete, false);
});

test("fetchMergeGroupFailures keeps every fetched failure annotation for attribution, past the display cap (issue #1433 review)", async () => {
  const ours = { id: 7, workflow_id: 42, head_branch: "gh-readonly-queue/main/pr-5-abc", created_at: "2026-01-02T00:00:00Z", conclusion: "failure" };
  const mates = Array.from({ length: 30 }, (_, i) => ({ path: "db/mate.ts", start_line: i, annotation_level: "failure", message: "mate" }));
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes("/actions/runs?")) return json({ workflow_runs: [ours] });
    if (url.includes("/runs/7/jobs")) return json({ jobs: [{ id: 70, name: "test", conclusion: "failure" }] });
    if (url.includes("/check-runs/70/annotations")) return json([...mates, { path: "app/mine.ts", start_line: 3, annotation_level: "failure", message: "boom" }]);
    return new Response("", { status: 200 });
  }) as typeof fetch;
  const got = await withTokenFetch(impl, () => fetchMergeGroupFailures("o/r", 5, "2026-01-01T00:00:00Z", "t"));
  assertStringIncludes(got?.failures[0]?.excerpt ?? "", "app/mine.ts:3");
});

// ── resolveReviewThread: transient vs definitive failures (issue #1661, PR #1709 review) ─────────

test("resolveReviewThread: an HTTP-200 GraphQL RATE_LIMITED payload rethrows as transient (caller re-polls)", async () => {
  let calls = 0;
  const rateLimited = (() => {
    calls++;
    return Promise.resolve(
      new Response(JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }), { status: 200 }),
    );
  }) as typeof fetch;
  const err = await assertRejects(() => withTokenFetch(rateLimited, () => resolveReviewThread("o/r", 7, "T_1", "tok")));
  assert(classifyGithubError(err).transient, "RATE_LIMITED must classify as transient");
  assertEquals(calls, 1, "no in-process mutation retry: the caller re-validates before any retry");
});

test("resolveReviewThread: a 5xx is rethrown after ONE attempt (no mutation retry that skips the guards)", async () => {
  let calls = 0;
  const failing = (() => {
    calls++;
    return Promise.resolve(new Response("boom", { status: 502 }));
  }) as typeof fetch;
  await assertRejects(() => withTokenFetch(failing, () => resolveReviewThread("o/r", 7, "T_1", "tok")));
  assertEquals(calls, 1);
});

test("resolveReviewThread: a non-rate-limit GraphQL error is a definitive false", async () => {
  const errored = (() =>
    Promise.resolve(new Response(JSON.stringify({ errors: [{ type: "FORBIDDEN", message: "nope" }] }), { status: 200 }))) as typeof fetch;
  assertEquals(await withTokenFetch(errored, () => resolveReviewThread("o/r", 7, "T_1", "tok")), false);
});

test("logExcerpt excludes passing runner rows from failure evidence (issue #1433 review)", () => {
  const log = [
    "ok         1.2s  app/failover.test.ts",
    "FAIL       2.0s  app/merge.test.ts",
    "ok         0.4s  app/other.test.ts",
    "ok         0.3s  app/third.test.ts",
    "ok 1 - failsafe holds",
    "# pass 3",
    "1 files in 9s (concurrency 4); slowest:",
    "     2.0s  app/failsafe.test.ts",
    "1 file(s) failed or timed out: app/merge.test.ts",
  ].join("\n");
  const got = logExcerpt(log, Number.POSITIVE_INFINITY);
  assertEquals(got.includes("failover"), false);
  assertEquals(got.includes("other.test"), false);
  assertEquals(got.includes("third.test"), false);
  assertEquals(got.includes("failsafe"), false);
  assertEquals(got.includes("app/merge.test.ts"), true);
});

test("logExcerpt drops a TAP Subtest heading whose result is ok, keeps a failing one (issue #1433 review)", () => {
  const log = ["# Subtest: app/failover.test.ts", "ok 1 - app/failover.test.ts", "# Subtest: app/x.test.ts", "not ok 2 - app/x.test.ts"].join("\n");
  const out = logExcerpt(log, 25, 0);
  assert(!out.includes("failover"), out);
  assertStringIncludes(out, "not ok 2 - app/x.test.ts");
  // A heading with no result row (truncated log) is not proven passing — kept.
  assertStringIncludes(logExcerpt("# Subtest: app/failover.test.ts", 25, 0), "failover");
});

// Issue #1777: the commit-list transport that binds dead-end landing evidence.
function commitsFetch(commitPages: unknown[], events: unknown = timeline(0), status = 200) {
  return (url: string | URL | Request): Promise<Response> => {
    const u = new URL(String(url));
    if (status !== 200) return Promise.resolve(new Response("{}", { status }));
    const page = Number(u.searchParams.get("page") ?? "1");
    if (u.pathname.endsWith("/graphql")) return Promise.resolve(new Response(JSON.stringify(events), { status: 200 }));
    return Promise.resolve(new Response(JSON.stringify(commitPages[page - 1] ?? []), { status: 200 }));
  };
}
// `totalCount` ignores `itemTypes` (it counts every timeline item), so fixtures carry a large unfiltered
// total: only `filteredCount` may decide a rewrite.
const timeline = (n: unknown) => ({ data: { repository: { pullRequest: { timelineItems: { totalCount: 37, filteredCount: n } } } } });
const shaN = (i: number) => i.toString(16).padStart(40, "0");
const commitPage = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ sha: shaN(from + i) }));

test("#1777 fetchPrCommitShas: concatenates multiple pages in order", async () => {
  const got = await withTokenFetch(commitsFetch([commitPage(0, 100), commitPage(100, 3)]) as typeof fetch, () => fetchPrCommitShas("o/r", 1, "t"));
  assertEquals(got?.length, 103);
  assertEquals(got?.[102], shaN(102));
});

test("#1777 fetchPrCommitShas: 249 commits are accepted, 250 (possibly truncated) fail closed", async () => {
  const at249 = await withTokenFetch(commitsFetch([commitPage(0, 100), commitPage(100, 100), commitPage(200, 49)]) as typeof fetch, () => fetchPrCommitShas("o/r", 1, "t"));
  assertEquals(at249?.length, 249);
  const at250 = await withTokenFetch(commitsFetch([commitPage(0, 100), commitPage(100, 100), commitPage(200, 50)]) as typeof fetch, () => fetchPrCommitShas("o/r", 1, "t"));
  assertEquals(at250, null);
});

test("#1777 fetchPrCommitShas: malformed SHAs and non-array pages fail closed", async () => {
  assertEquals(await withTokenFetch(commitsFetch([[{ sha: "nothex" }]]) as typeof fetch, () => fetchPrCommitShas("o/r", 1, "t")), null);
  assertEquals(await withTokenFetch(commitsFetch([[{}]]) as typeof fetch, () => fetchPrCommitShas("o/r", 1, "t")), null);
  assertEquals(await withTokenFetch(commitsFetch([{ message: "x" }]) as typeof fetch, () => fetchPrCommitShas("o/r", 1, "t")), null);
});

test("#1777 fetchPrCommitShas: an unreadable response throws (the caller fails closed)", async () => {
  await assertRejects(() => withTokenFetch(commitsFetch([], [], 500) as typeof fetch, () => fetchPrCommitShas("o/r", 1, "t")));
});

test("#1777 fetchPrCommitShas: a force-pushed PR (or malformed event history) yields no evidence", async () => {
  const pages = [commitPage(0, 2)];
  assertEquals(await withTokenFetch(commitsFetch(pages, timeline(1)) as typeof fetch, () => fetchPrCommitShas("o/r", 1, "t")), null);
  assertEquals(await withTokenFetch(commitsFetch(pages, timeline("1")) as typeof fetch, () => fetchPrCommitShas("o/r", 1, "t")), null);
  assertEquals(await withTokenFetch(commitsFetch(pages, { message: "x" }) as typeof fetch, () => fetchPrCommitShas("o/r", 1, "t")), null);
  assertEquals((await withTokenFetch(commitsFetch(pages, timeline(0)) as typeof fetch, () => fetchPrCommitShas("o/r", 1, "t")))?.length, 2);
});

// Review: REST issue-events never lists base force-pushes, so the reader must use the GraphQL
// timeline (BaseRefForcePushedEvent / HeadRefForcePushedEvent) and fail closed when unreadable.
function timelineFetch(respond: (itemType: string) => unknown, seen: string[] = []) {
  return async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    if (!u.pathname.endsWith("/graphql")) return new Response("{}", { status: 404 });
    const q = String(JSON.parse(String(init?.body ?? "{}")).query ?? "");
    const itemType = /itemTypes:\[(\w+)\]/.exec(q)?.[1] ?? "";
    seen.push(itemType);
    return new Response(JSON.stringify(respond(itemType)), { status: 200 });
  };
}

test("#1777 prBaseRewritten: reads BaseRefForcePushedEvent from the GraphQL timeline, not REST events", async () => {
  const seen: string[] = [];
  const f = timelineFetch((t) => timeline(t === "BASE_REF_FORCE_PUSHED_EVENT" ? 2 : 0), seen);
  assertEquals(await withTokenFetch(f as typeof fetch, () => prBaseRewritten("o/r", 1, "t")), true);
  assertEquals(seen, ["BASE_REF_FORCE_PUSHED_EVENT"]);
  assertEquals(await withTokenFetch(timelineFetch(() => timeline(0)) as typeof fetch, () => prBaseRewritten("o/r", 1, "t")), false);
});

test("#1777 prBaseRewritten / prHeadRewritten: query filteredCount; an unfiltered totalCount is never a rewrite", async () => {
  const queries: string[] = [];
  const f = async (_u: string | URL | Request, init?: RequestInit): Promise<Response> => {
    queries.push(String(JSON.parse(String(init?.body ?? "{}")).query ?? ""));
    return new Response(JSON.stringify({ data: { repository: { pullRequest: { timelineItems: { totalCount: 12, filteredCount: 0 } } } } }), { status: 200 });
  };
  assertEquals(await withTokenFetch(f as typeof fetch, () => prBaseRewritten("o/r", 1, "t")), false);
  assertEquals(await withTokenFetch(f as typeof fetch, () => prHeadRewritten("o/r", 1, "t")), false);
  for (const q of queries) assertEquals(/\{filteredCount\}/.test(q) && !q.includes("totalCount"), true);
});

test("#1777 prBaseRewritten / prHeadRewritten: unreadable timeline fails closed", async () => {
  for (const bad of [{}, { data: null }, timeline(null), timeline(-1), timeline(1.5)]) {
    assertEquals(await withTokenFetch(timelineFetch(() => bad) as typeof fetch, () => prBaseRewritten("o/r", 1, "t")), null);
    assertEquals(await withTokenFetch(timelineFetch(() => bad) as typeof fetch, () => prHeadRewritten("o/r", 1, "t")), null);
  }
  await assertRejects(() => withTokenFetch(timelineFetch(() => ({ errors: [{ message: "boom" }] })) as typeof fetch, () => prBaseRewritten("o/r", 1, "t")));
  assertEquals(await withTokenFetch(timelineFetch(() => timeline(1)) as typeof fetch, () => prBaseRewritten("o/r", 1, "")), null);
});

test("#1985: a cancelled duplicate CI run (unexpanded matrix name) does not block the merge loop", () => {
  const rollup = [
    { name: "test (${{ matrix.os }})", workflowName: "CI", status: "COMPLETED", conclusion: "CANCELLED", detailsUrl: "https://github.com/o/r/actions/runs/1/job/1" },
    { name: "test (ubuntu-latest)", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/o/r/actions/runs/2/job/2" },
  ];
  // Derive the PrState check fields with the same helpers `fetchPrState` uses.
  const failing = failingCheckNames(rollup);
  const s = mergePrState({
    mergeStateStatus: "UNSTABLE",
    failingChecks: failing.length,
    failingCheckNames: failing,
    totalChecks: allCheckNames(rollup).length,
    presentCheckNames: allCheckNames(rollup),
    pendingCheckNames: pendingCheckNames(rollup),
    checkGateConclusions: checkGateConclusions(rollup),
  });
  assertEquals(failing, [], "no failing check for fix-ci to chase");
  assertEquals(classifyMergeability(s, protocolWith({ requiredChecks: reqChecks("test (ubuntu-latest)") })), "ready");
  assertEquals(classifyMergeability(s), "ready");
});
