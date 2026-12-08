// Issue #1182: open intermittent-test issues per watched repo — parsing, caching, failure reporting.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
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
  // An errored entry is retried even within the TTL, and recovery clears stale.
  await refreshIntermittentTests({ repos: ["o/r"], now: () => t, fetch: async () => rows, ttlMs: 1000 });
  const [r2] = intermittentReport(["o/r"], t, 1000);
  assertEquals([r2.count, r2.stale, r2.error], [1, false, null]);
});
