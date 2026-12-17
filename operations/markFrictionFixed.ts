// POST /app/api/actions/friction/fixed → operationId `markFrictionFixed` (issue #1382). Records "fixed in
// <version>, deployed at T" for a friction issue; every later sweep runs app/friction.ts `checkFixes`
// on it (regression reopen, or a verified close after NANO_FRICTION_VERIFY_RUNS clean runs).
import { frictionRepo, markFixed } from "../app/friction.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("markFrictionFixed", async ({ body }, app) => {
  const configured = frictionRepo() ?? "";
  const repo = typeof body?.repo === "string" && body.repo.trim() !== "" ? body.repo.trim() : configured;
  // Scheduled fix checks only visit NANO_FRICTION_REPO: a fix stored under any other repo would never
  // be checked, so reject it rather than return a misleading success.
  if (repo !== configured) return { status: 400, body: { ok: false, error: `\`repo\` must be the friction repo (NANO_FRICTION_REPO=${configured || "unset"})` } };
  const res = await markFixed(app.data, { repo, issue: body?.issue, version: body?.version, deployedAt: body?.deployedAt });
  if (typeof res === "string") return { status: 400, body: { ok: false, error: res } };
  app.log.info("friction fix recorded", { repo: res.repo, issue: res.issue_number, version: res.version, deployedAt: res.deployed_at });
  return { status: 200, body: { ok: true, fix: res } };
});
