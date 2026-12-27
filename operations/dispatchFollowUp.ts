// POST /app/api/actions/followups/dispatch → operationId `dispatchFollowUp` (issue #1259).
// The Follow-ups page's "Dispatch" row action: approve ONE held / listed / review / skipped follow-up
// for the dispatch stage. It only flips the row to `approved` (`approveFollowUp`); the poller's ONE
// replay-safe dispatch loop (`pollFollowUps` → `runFollowUpDispatches`) then starts it, so the
// live-run, closed-issue and already-dispatched guards all still apply.
//
// Like the other page row actions (`acknowledgePr`, `adoptPr`) this is an operator door reached through
// the authenticated app-view gateway; the page runtime cannot attach the shared webhook secret header.

import { approveFollowUp } from "../app/followUps.ts";
import { serialSync } from "../app/serialTx.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("dispatchFollowUp", async ({ body }, app) => {
  const prKey = typeof body?.prKey === "string" ? body.prKey.trim() : "";
  const issueRef = typeof body?.issueRef === "string" ? body.issueRef.trim() : "";
  if (!prKey || !issueRef) return { status: 400, body: { ok: false, error: "prKey and issueRef are required" } };
  const exists = app.data.source().db.all("SELECT 1 FROM followups WHERE pr_key = ? AND issue_ref = ?", [prKey, issueRef]).length > 0;
  if (!exists) return { status: 404, body: { ok: false, error: `no follow-up ${issueRef} harvested from ${prKey}` } };
  if (!(await serialSync(() => approveFollowUp(app.data, prKey, issueRef)))) {
    return { status: 409, body: { ok: false, error: `${issueRef} is not awaiting a decision (already approved, dispatched or closed)` } };
  }
  app.log.info("follow-up approved for dispatch", { prKey, issueRef });
  return { status: 200, body: { ok: true, message: `${issueRef} approved — the poller dispatches it on its next pass` } };
});
