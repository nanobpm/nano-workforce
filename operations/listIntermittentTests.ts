// GET /app/api/intermittent-tests → operationId `listIntermittentTests` (issue #1182).
// Per watched repo (NANO_WORKFORCE_WATCHED_REPOS), the open `intermittent-test` issues — number,
// title, URL, labels, age, last-seen run — for the operator's hourly sweep. Served from the cache the
// poller refreshes (app/intermittentTests.ts); only a repo with no cache entry yet is read on demand
// (shared with any in-flight read), so a request never re-fetches a fresh, stale or failed repo. A
// failed lookup reports `error` (never a silent zero) and keeps earlier data flagged `stale: true`.

import { intermittentReport, refreshIntermittentTests, watchedRepos } from "../app/intermittentTests.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("listIntermittentTests", async ({ req }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("listIntermittentTests rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const repos = watchedRepos();
  await refreshIntermittentTests({ repos, onlyMissing: true });
  const items = intermittentReport(repos, Date.now());
  return {
    status: 200,
    body: { items, page: { totalItems: items.length }, generatedAt: new Date().toISOString() },
  };
});
