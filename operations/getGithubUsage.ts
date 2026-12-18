// GET /app/api/github-usage → operationId `getGithubUsage` (issue #1345). The scriptable read of the
// GitHub quota spend (`d8ctl … github-usage --since=24h|7d|30d|90d --pool=graphql|core`), from the ONE
// canonical `githubUsageSummary` (app/githubUsage.ts) the Velocity "GitHub quota" panel also renders.
// Read-only and advisory.
//
// The optional shared-secret guard stays HERE (the runtime does not enforce OpenAPI `security`): when
// NANO_PR_WEBHOOK_SECRET is set, callers must present it via the x-hook-secret header. Unset → open.
import { githubUsageSummary, parseGithubUsageRange } from "../app/githubUsage.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getGithubUsage", ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getGithubUsage rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseGithubUsageRange(query.since);
  if (!since) return { status: 400, body: { error: "since must be one of 24h, 7d, 30d, 90d" } };
  const body = githubUsageSummary(app.data.source().db, { since, nowMs: Date.now(), pool: query.pool ?? null });
  return { status: 200, body };
});
