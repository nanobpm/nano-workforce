// Issue #1182: open intermittent-test issues per watched repo — parsing, caching, failure reporting.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  fetchOpenIntermittentIssues,
  INTERMITTENT_TEST_LABEL,
  intermittentReport,
  lastSeenRun,
  parseIssuesPayload,
  refreshIntermittentTests,
  resetIntermittentCacheForTests,
  watchedRepos,
} from "./intermittentTests.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-08T00:00:00Z");

const issue = (n: number, created: string, body = "") => ({
  number: n,
  title: `flaky ${n}`,
  html_url: `https://github.com/o/r/issues/${n}`,
  labels: [{ name: "intermittent-test" }, "ci"],
  created_at: created,
  body,
});

test("watchedRepos: comma-separated, trimmed, deduped, invalid dropped, empty = none", () => {
  assertEquals(watchedRepos({}), []);
  assertEquals(watchedRepos({ NANO_WORKFORCE_WATCHED_REPOS: "  " }), []);
  assertEquals(watchedRepos({ NANO_WORKFORCE_WATCHED_REPOS: " a/b, c/d ,a/b,bogus,," }), ["a/b", "c/d"]);
});

test("parseIssuesPayload: flattens slurped pages and drops pull requests", () => {
  const out = parseIssuesPayload([[issue(1, "2026-12-01T00:00:00Z")], [{ ...issue(2, "x"), pull_request: {} }]]);
  assertEquals(out.length, 1);
  assertEquals(out[0].number, 1);
  assertEquals(out[0].labels, ["intermittent-test", "ci"]);
});

test("lastSeenRun: the last Actions run link in the body, else null", () => {
  assertEquals(lastSeenRun("none"), null);
  assertEquals(
    lastSeenRun("seen https://github.com/o/r/actions/runs/1 then https://github.com/o/r/actions/runs/2/job/3"),
    "https://github.com/o/r/actions/runs/2/job/3",
  );
});

test("empty list: count 0, not stale, no error", async () => {
  resetIntermittentCacheForTests();
  await refreshIntermittentTests({ repos: ["o/r"], now: () => NOW, fetch: async () => [] });
  const [r] = intermittentReport(["o/r"], NOW);
  assertEquals([r.count, r.issues.length, r.stale, r.error], [0, 0, false, null]);
});

test("populated list: count, age, link, oldest first", async () => {
  resetIntermittentCacheForTests();
  const rows = parseIssuesPayload([
    issue(1, new Date(NOW - 2 * DAY).toISOString()),
    issue(2, new Date(NOW - 9 * DAY).toISOString(), "https://github.com/o/r/actions/runs/77"),
  ]);
  await refreshIntermittentTests({ repos: ["o/r"], now: () => NOW, fetch: async () => rows });
  const [r] = intermittentReport(["o/r"], NOW);
  assertEquals(r.count, 2);
  assertEquals(
    r.issues.map((i) => [i.number, i.ageDays, i.url, i.lastSeenRun]),
    [
      [2, 9, "https://github.com/o/r/issues/2", "https://github.com/o/r/actions/runs/77"],
      [1, 2, "https://github.com/o/r/issues/1", null],
    ],
  );
});

test("failed lookup with no earlier data: reports the error, count null (never a silent zero)", async () => {
  resetIntermittentCacheForTests();
  await refreshIntermittentTests({
    repos: ["o/r"],
    now: () => NOW,
    fetch: async () => {
      throw new Error("HTTP 404: Not Found");
    },
  });
  const [r] = intermittentReport(["o/r"], NOW);
  assertEquals([r.count, r.error, r.stale], [null, "HTTP 404: Not Found", false]);
});

test("unread repo reports an error, not zero", () => {
  resetIntermittentCacheForTests();
  const [r] = intermittentReport(["x/y"], NOW);
  assertEquals([r.count, r.error], [null, "not fetched yet"]);
});

test("cache: a fresh entry is not re-read within the TTL; an expired one is", async () => {
  resetIntermittentCacheForTests();
  let calls = 0;
  let t = NOW;
  const fetch = async () => {
    calls++;
    return [];
  };
  await refreshIntermittentTests({ repos: ["o/r"], now: () => t, fetch, ttlMs: 1000 });
  t += 500;
  await refreshIntermittentTests({ repos: ["o/r"], now: () => t, fetch, ttlMs: 1000 });
  assertEquals(calls, 1);
  t += 1000;
  await refreshIntermittentTests({ repos: ["o/r"], now: () => t, fetch, ttlMs: 1000 });
  assertEquals(calls, 2);
});

test("rate limit: keeps earlier data flagged stale with the error, and retries next pass", async () => {
  resetIntermittentCacheForTests();
  let t = NOW;
  const rows = parseIssuesPayload([issue(5, new Date(NOW - DAY).toISOString())]);
  await refreshIntermittentTests({ repos: ["o/r"], now: () => t, fetch: async () => rows, ttlMs: 1000 });
  t += 2000;
  const limited = async () => {
    throw new Error("API rate limit exceeded");
  };
  await refreshIntermittentTests({ repos: ["o/r"], now: () => t, fetch: limited, ttlMs: 1000 });
  const [r] = intermittentReport(["o/r"], t, 1000);
  assertEquals([r.count, r.stale, r.error], [1, true, "API rate limit exceeded"]);
  // An errored entry is retried once the backoff has passed, and recovery clears stale.
  t += 1000;
  await refreshIntermittentTests({ repos: ["o/r"], now: () => t, fetch: async () => rows, ttlMs: 1000, backoffMs: 1000 });
  const [r2] = intermittentReport(["o/r"], t, 1000);
  assertEquals([r2.count, r2.stale, r2.error], [1, false, null]);
});

test("failed repo: not re-read within the backoff, re-read after it", async () => {
  resetIntermittentCacheForTests();
  let t = NOW;
  let calls = 0;
  const limited = async () => {
    calls++;
    throw new Error("API rate limit exceeded");
  };
  const opts = { repos: ["o/r"], fetch: limited, ttlMs: 1000, backoffMs: 5000 };
  await refreshIntermittentTests({ ...opts, now: () => t });
  t += 4999;
  await refreshIntermittentTests({ ...opts, now: () => t });
  assertEquals(calls, 1);
  t += 1;
  await refreshIntermittentTests({ ...opts, now: () => t });
  assertEquals(calls, 2);
});

test("concurrent refreshes share one in-flight read per repo", async () => {
  resetIntermittentCacheForTests();
  let calls = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const fetch = async () => {
    calls++;
    await gate;
    return [];
  };
  const a = refreshIntermittentTests({ repos: ["o/r"], now: () => NOW, fetch });
  const b = refreshIntermittentTests({ repos: ["o/r"], now: () => NOW, fetch });
  release();
  await Promise.all([a, b]);
  assertEquals(calls, 1);
  assertEquals(intermittentReport(["o/r"], NOW)[0].count, 0);
});

test("onlyMissing (request path): reads an unread repo, never re-reads a cached or failed one", async () => {
  resetIntermittentCacheForTests();
  let calls = 0;
  const fail = async () => {
    calls++;
    throw new Error("boom");
  };
  const opts = { repos: ["o/r"], fetch: fail, onlyMissing: true, backoffMs: 0, ttlMs: 0 };
  await refreshIntermittentTests({ ...opts, now: () => NOW });
  await refreshIntermittentTests({ ...opts, now: () => NOW + 10 * DAY });
  assertEquals(calls, 1);
});

test("onlyMissing (request path): a cached repo is served at once, never waits on an in-flight refresh", async () => {
  resetIntermittentCacheForTests();
  await refreshIntermittentTests({ repos: ["o/r"], now: () => NOW, fetch: async () => [] });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const slow = refreshIntermittentTests({
    repos: ["o/r"],
    now: () => NOW + 10 * DAY,
    fetch: async () => {
      await gate;
      return [];
    },
  });
  let done = false;
  const req = refreshIntermittentTests({ repos: ["o/r"], now: () => NOW, onlyMissing: true }).then(() => {
    done = true;
  });
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(done, true);
  release();
  await Promise.all([slow, req]);
});

// --- production token reader (fetchOpenIntermittentIssues): pagination + failure guards ---

type FetchCall = { url: string; signal: AbortSignal | null };

function issuesFetch(
  pages: unknown[][],
  calls: FetchCall[],
  opts: { failPage?: number; endless?: boolean } = {},
): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, signal: init?.signal ?? null });
    const page = Number(new URL(url).searchParams.get("page"));
    if (page === opts.failPage) return new Response("rate limited", { status: 403, statusText: "Forbidden" });
    const headers = new Headers({ "content-type": "application/json" });
    if (opts.endless || page < pages.length) headers.set("link", `<${url.replace(/page=\d+/, `page=${page + 1}`)}>; rel="next"`);
    return new Response(JSON.stringify(pages[page - 1] ?? []), { status: 200, headers });
  };
}

async function withTokenTransport<T>(fetchImpl: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const keys = ["NANO_PR_GITHUB_TRANSPORT", "GITHUB_TOKEN"];
  const prev = keys.map((k) => process.env[k]);
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "t0ken";
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    keys.forEach((k, i) => {
      if (prev[i] === undefined) delete process.env[k];
      else process.env[k] = prev[i];
    });
  }
}

const tokIssue = (n: number) => issue(n, "2026-12-01T00:00:00Z");

test("token reader: reads every page, sharing one abort signal across pages", async () => {
  const calls: FetchCall[] = [];
  const got = await withTokenTransport(issuesFetch([[tokIssue(1), tokIssue(2)], [tokIssue(3)]], calls), () =>
    fetchOpenIntermittentIssues("o/r"),
  );
  assertEquals(
    got.map((i) => i.number),
    [1, 2, 3],
  );
  assertEquals(calls.length, 2);
  assertEquals(calls[0].signal !== null && calls[0].signal === calls[1].signal, true);
  assertEquals(calls[0].url.includes(`labels=${INTERMITTENT_TEST_LABEL}`), true);
});

test("token reader: a later-page failure fails the lookup (never a partial count)", async () => {
  const calls: FetchCall[] = [];
  let err = "";
  await withTokenTransport(issuesFetch([[tokIssue(1)], [tokIssue(2)]], calls, { failPage: 2 }), () =>
    fetchOpenIntermittentIssues("o/r").catch((e: unknown) => {
      err = String(e);
    }),
  );
  assertEquals(err.includes("github 403"), true);
});

test("token reader: exhausting the page cap fails the lookup", async () => {
  const calls: FetchCall[] = [];
  let err = "";
  await withTokenTransport(issuesFetch([], calls, { endless: true }), () =>
    fetchOpenIntermittentIssues("o/r").catch((e: unknown) => {
      err = String(e);
    }),
  );
  assertEquals([err.includes("incomplete lookup"), calls.length], [true, 20]);
});
