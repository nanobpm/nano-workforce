// POST /app/api/actions/pr-slot/start → operationId `startHeldPrSlot` (issue #2052): start one item the
// repo's `prLimit` holds, past the limit. A held plan wave starts one slice. Audited. Operator-only:
// excluded from the MCP surface.

import { requireOperator } from "../app/identity.ts";
import { startHeldSlot } from "../app/prSlots.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("startHeldPrSlot", async ({ req, body, caller }, app) => {
  const operator = requireOperator(caller);
  if (!operator.ok) return { status: operator.status, body: operator.body };
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("startHeldPrSlot rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const repo = body?.repo?.trim();
  const runKey = body?.runKey?.trim();
  if (!repo || !runKey) return { status: 400, body: { error: "repo and runKey are required" } };
  if (!app.data) return { status: 503, body: { error: "no data layer" } };
  const actor = body.actor?.trim() || "operator";
  const started = await startHeldSlot(app.data, app.engine ?? null, { repo, runKey, actor });
  app.log.info(`audit: PR slot start repo=${repo} runKey=${runKey} actor=${actor} started=${started}`);
  return { status: started ? 200 : 404, body: { repo, runKey, started, actor } };
});
