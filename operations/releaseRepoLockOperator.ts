// POST /app/api/actions/lock/release → operationId `releaseRepoLockOperator` (issue #1320):
// `nwf lock release <repo> <runKey>` — the operator-only unstick for a stuck lock holder.
//
// Routes through the ONE release primitive (`releaseRepoLock`, app/repoLockStore.ts), unfenced (an
// operator override names the run, not an incarnation), so the next waiter is granted and woken
// exactly as on a normal release. Audited: every call is logged with the actor, the reason and the
// rows it released/granted. An implicit (legacy) holder
// is released by recording a released tombstone for it (`releaseImplicit`). Operator-only: excluded from the MCP surface (agents escalate instead).

import { requireOperator } from "../app/identity.ts";
import { releaseRepoLock } from "../app/repoLockStore.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export default defineOperation("releaseRepoLockOperator", async ({ req, body, caller }, app) => {
  // Issue #1189: an operator-only command (no-op with auth disabled — the single operator).
  const operator = requireOperator(caller);
  if (!operator.ok) return { status: operator.status, body: operator.body };

  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("releaseRepoLockOperator rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const src: unknown = body;
  const field = (k: string): string => (typeof src === "object" && src !== null ? str(Reflect.get(src, k)) : "");
  const repo = field("repo");
  const runKey = field("runKey");
  if (!repo || !runKey) return { status: 400, body: { error: "repo and runKey are required" } };
  if (!app.data) return { status: 503, body: { error: "no data layer" } };
  const actor = field("actor") || "operator";
  const reason = field("reason") || null;
  const res = await releaseRepoLock(app.data, app.engine ?? null, { repo, runKey, releaseImplicit: true });
  app.log.info(
    `audit: lock release repo=${repo} runKey=${runKey} actor=${actor} reason=${reason ?? "-"} released=${res.released} granted=${res.granted.join(",") || "-"}`,
  );
  return { status: res.released ? 200 : 404, body: { repo, runKey, released: res.released, granted: res.granted, actor, reason } };
});
