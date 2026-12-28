// POST /app/api/actions/restore/end → operationId `endRestorePending` (issue #2041): `nwf holds end`.
//
// The one command that ends the recovery after a restore (app/restoreSwitch.ts). It refuses while a held run is
// undecided. `main.ts` then starts the process over, with its workers and pollers.
//
// Operator-only: excluded from the MCP surface.

import { requireOperator } from "../app/identity.ts";
import { endRestore } from "../app/restoreHolds.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("endRestorePending", async ({ req, body, caller }, app) => {
  const operator = requireOperator(caller);
  if (!operator.ok) return { status: operator.status, body: operator.body };
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("endRestorePending rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  if (!app.data) return { status: 503, body: { error: "no data layer" } };
  const actor = body?.actor?.trim() || "operator";
  const refused = await endRestore(app.data, app.engine);
  if (refused !== null) return { status: 409, body: { error: refused } };
  app.log.info(`audit: recovery after a restore ended actor=${actor}`);
  return { status: 200, body: { ended: true, actor } };
});
