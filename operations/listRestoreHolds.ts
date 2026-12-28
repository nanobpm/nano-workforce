// GET /app/api/restore/holds → operationId `listRestoreHolds` (issue #2041): `nwf holds list`.
//
// The runs held after a restore (app/restoreHolds.ts), one entry per run, until an operator resumes or
// cancels each one with `resolveRestoreHold`. The optional shared-secret guard stays HERE.

import { listEnvelope } from "../app/apiShape.ts";
import { heldRuns } from "../app/restoreHolds.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("listRestoreHolds", async ({ req }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("listRestoreHolds rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  return { status: 200, body: listEnvelope(app.data ? await heldRuns(app.data) : []) };
});
