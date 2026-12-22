// GET /app/api/auto-resolutions/eligibility → operationId `listStewardEligibility` (issue #1703). Read-only
// escalation-steward eligibility diagnostics: the newest collect ticks with per-outcome totals and the
// per-task outcome (why each open escalation was or wasn't auto-resolved). Never carries question text.
// Projection over `escalation_steward_ticks` (app/escalationSteward.ts). Same optional secret guard as
// `listAutoResolutions`.
import { listEnvelope } from "../app/apiShape.ts";
import { listStewardTicks } from "../app/escalationSteward.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("listStewardEligibility", async ({ query, req }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("listStewardEligibility rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
  const rawLimit = Number(str(query.limit) ?? "10");
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 50) : 10;
  const ticks = await listStewardTicks(app.data, { limit, userTaskKey: str(query.userTaskKey), subjectKey: str(query.subject) });
  return { status: 200, body: listEnvelope(ticks) };
});
