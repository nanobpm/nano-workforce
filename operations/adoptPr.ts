// POST /app/api/actions/adopt-pr → operationId `adoptPr` (issue #1223).
// Adopt an unmanaged open PR: start its convergence loop through the ONE canonical `submitPr` path
// (`adoptUnmanagedPr`, app/service.ts), which dedupes on prKey — adopting twice (or racing the
// auto-adopt pass) starts exactly one loop — and drop it from the unmanaged list.
//
// Like `startConvergenceLoop` (the door it specialises) this is NOT guarded by NANO_PR_WEBHOOK_SECRET:
// the Unmanaged PRs page's Adopt row action posts here, and the page runtime cannot attach the header.

import { withProcessInstanceKey } from "../app/apiShape.ts";
import { declaredAgentOf } from "../app/declaredAgent.ts";
import { admitSubmitter, withDeclaredAgent } from "../app/identity.ts";
import { parsePr } from "../app/prParse.ts";
import { asSubmission } from "../app/restoreSwitch.ts";
import { adoptUnmanagedPr, defaultAdoptHeadReader, defaultAdoptMergedReader } from "../app/unmanagedPrPass.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("adoptPr", async ({ body, caller, req }, app) => {
  const parsed = parsePr(body?.pr);
  if (!parsed) return { status: 400, body: { error: "could not parse PR (use owner/repo#123 or a PR URL)" } };
  const autoMerge = body && "autoMerge" in body ? body.autoMerge : undefined;
  if (autoMerge !== undefined && typeof autoMerge !== "boolean") {
    return { status: 400, body: { error: "autoMerge must be a boolean (true or false)" } };
  }
  // Issue #1189: the same admission as every other submit door — write access to the repo, and the
  // caller recorded as the run's submitter / escalation owner (auth off → unchanged).
  const access = await admitSubmitter(caller, parsed.repo);
  if (!access.ok) return { status: access.status, body: access.body };
  const result = await asSubmission(parsed.prKey, () => adoptUnmanagedPr(app.data, app.engine, parsed, autoMerge, defaultAdoptHeadReader, defaultAdoptMergedReader, false, withDeclaredAgent(access.ownership, declaredAgentOf(req, app.log))));
  const alreadyRunning = "alreadyRunning" in result && result.alreadyRunning === true;
  app.log.info("unmanaged PR adopted", { prKey: parsed.prKey, alreadyRunning });
  return { status: 202, body: withProcessInstanceKey(result) };
});
