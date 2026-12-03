// POST /app/api/actions/start/triage → operationId `startTriage` (issue #1157). Starts the
// issue-triage process (resources/processes/issue-triage.bpmn) for one issue; the domain logic —
// parse, double-start guard, row seed, instance start — is `startTriage` in app/triage.ts.
import { currentTriageGithub, startTriage, TriageAlreadyRunningError, TriageInputError } from "../app/triage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

//
// INTENTIONALLY UNGUARDED (no NANO_PR_WEBHOOK_SECRET / x-hook-secret check), like every other start
// door (startFeature, startPlanFanout, startConvergenceLoop): the Triage page's Start form is a
// DECLARATIVE actionForm that posts only `{path, body}` and structurally cannot attach a custom
// header, so a header guard would 401 the page's own form whenever a secret is configured (see the
// same rationale in operations/saveToLibrary.ts). The double-start guard and input validation still apply.

export default defineOperation("startTriage", async ({ body }, app) => {
  const issue = body && typeof body === "object" && typeof body.issue === "string" ? body.issue : "";
  if (issue.trim() === "") return { status: 400, body: { error: "issue is required (owner/repo#123 or an issue URL)" } };
  const token = process.env.GITHUB_TOKEN ?? "";
  try {
    const replyTimeout = typeof body.replyTimeout === "string" ? body.replyTimeout : undefined;
    const started = await startTriage({ data: app.data, engine: app.engine, github: currentTriageGithub(token) }, issue, { replyTimeout });
    app.log.info("triage started", { ...started });
    return { status: 200, body: started };
  } catch (err) {
    if (err instanceof TriageInputError) return { status: 400, body: { error: err.message } };
    if (err instanceof TriageAlreadyRunningError) return { status: 409, body: { error: err.message } };
    throw err;
  }
});
