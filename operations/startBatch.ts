// POST /app/api/actions/start/batch → operationId `startBatch` (`nwf start batch`, issue #1291).
// Starts the batch-plan process for a set of issues in one repository. It never dispatches: the process
// ends with a STAGED delivery graph the operator confirms once in the cockpit (ADR 0005 Decision 7), or,
// with `planOnly`, with a recorded plan only. Like the other start doors it takes no shared-secret header.
import { BatchInputError, type BatchRequest, BatchUnavailableError, currentBatchGithub, startBatch } from "../app/batchDispatch.ts";
import { resolvePublicOrigin } from "../app/resolveApiBase.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("startBatch", async ({ body, req }, app) => {
  const request: BatchRequest = body ?? {};
  try {
    const started = await startBatch({ data: app.data, engine: app.engine, github: currentBatchGithub(), origin: resolvePublicOrigin(req) }, request);
    app.log.info("batch started", { runId: started.runId, repo: started.repo, issues: started.issues.length, planOnly: started.planOnly });
    return { status: 200, body: { ...started, next: `Read the waves with \`nwf batch status ${started.runId}\`.` } };
  } catch (err) {
    if (err instanceof BatchInputError) return { status: 400, body: { error: err.message } };
    if (err instanceof BatchUnavailableError) return { status: 503, body: { error: err.message } };
    throw err;
  }
});
