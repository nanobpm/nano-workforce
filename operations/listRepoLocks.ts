// GET /app/api/locks → operationId `listRepoLocks` (issue #1320): `nwf lock status [repo]`.
//
// Read-only projection of the per-repo readers-writer lock (issue #1290): per repo, the holders (lock
// rows plus implicit legacy shared holders), the FIFO queue with each waiter's position and what it
// drains behind, and the pending exclusive request. One source: app/repoLockView.ts over `repo_locks`.
//
// The optional shared-secret guard stays HERE (mirrors `listIncidents`).

import { listEnvelope } from "../app/apiShape.ts";
import { repoLockViews } from "../app/repoLockView.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("listRepoLocks", async ({ req }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("listRepoLocks rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  if (!app.data) return { status: 200, body: listEnvelope([]) };
  const repo = (req.query.get("repo") ?? "").trim() || null;
  return { status: 200, body: listEnvelope(await repoLockViews(app.data, repo)) };
});
