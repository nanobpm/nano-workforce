// POST /app/api/actions/priority/set → operationId `setRunPriority` (issue #2053): change a run's
// priority while it runs, with its waiting jobs. Audited. Operator-only: excluded from the MCP surface.

import { engineHeaderSource } from "../app/engineAuth.ts";
import { resolveEngineAddress } from "../app/enginePreflight.ts";
import { requireOperator } from "../app/identity.ts";
import { PRIORITY_ERROR, parsePriority } from "../app/priority.ts";
import { changeRunPriority } from "../app/priorityPasses.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";
const ENGINE_BASE = resolveEngineAddress().restAddress.replace(/\/+$/, "");

export default defineOperation("setRunPriority", async ({ req, body, caller }, app) => {
  const operator = requireOperator(caller);
  if (!operator.ok) return { status: operator.status, body: operator.body };
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("setRunPriority rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const key = body?.key?.trim();
  if (!key) return { status: 400, body: { error: "key is required" } };
  const { priority } = { priority: undefined, ...parsePriority(body?.priority) };
  if (priority === undefined) return { status: 400, body: { error: PRIORITY_ERROR } };
  if (!app.data) return { status: 503, body: { error: "no data layer" } };
  const actor = body.actor?.trim() || "operator";
  let change: Awaited<ReturnType<typeof changeRunPriority>>;
  try {
    change = await changeRunPriority(app.data, { base: ENGINE_BASE, headers: engineHeaderSource({ "content-type": "application/json" }) }, key, priority);
  } catch (err) {
    app.log.warn("setRunPriority: the change failed before it reached the engine", { key, err: String(err) });
    app.log.info(`audit: priority set key=${key} priority=${priority} actor=${actor} stored=unconfirmed complete=false`);
    return { status: 502, body: { error: "the change failed, and the priority may not be stored; try again" } };
  }
  if (!change) return { status: 404, body: { error: `no run ${key}` } };
  if (change.error) app.log.warn("setRunPriority: engine update failed", { key, err: change.error });
  app.log.info(`audit: priority set key=${key} priority=${priority} actor=${actor} jobs=${change.jobs} complete=${change.complete}`);
  if (!change.complete) return { status: 502, body: { error: "the priority is stored, but not every instance or waiting job could be updated, or a start has not been confirmed yet; try again" } };
  return { status: 200, body: { key, priority, actor, changed: change.keys, instances: change.instances, jobs: change.jobs } };
});
