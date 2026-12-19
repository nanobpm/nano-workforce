// POST /app/api/actions/friction/outage → operationId `addFrictionOutage` (issue #1382). Declares an
// outage window `[start, end, reason]`: friction signals inside it are kept but don't count toward
// thresholds, recurrence comments, reopening or fix regressions (app/friction.ts `OUTSIDE_OUTAGE`).
import { addOutage } from "../app/friction.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("addFrictionOutage", async ({ body }, app) => {
  const res = await addOutage(app.data, { start: body?.start, end: body?.end, reason: body?.reason });
  if (typeof res === "string") return { status: 400, body: { ok: false, error: res } };
  app.log.info("friction outage declared", { id: res.id, start: res.start_at, end: res.end_at });
  return { status: 200, body: { ok: true, outage: res } };
});
