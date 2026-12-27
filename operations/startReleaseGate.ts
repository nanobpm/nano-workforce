// POST /app/api/actions/start/release-gate → operationId `startReleaseGate` (issue #1359). Starts the
// release gate (resources/processes/release-gate.bpmn) for one repo; domain logic in app/releaseGate.ts.
// Unguarded like every other start door (startTriage): the Deferred page's declarative form cannot
// attach a custom header.
import { ReleaseGateInputError, startReleaseGate } from "../app/releaseGate.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("startReleaseGate", async ({ body }, app) => {
  const repo = body && typeof body === "object" && typeof body.repo === "string" ? body.repo : "";
  if (repo.trim() === "") return { status: 400, body: { error: "repo is required (owner/repo)" } };
  try {
    const mode = typeof body.mode === "string" ? body.mode : undefined;
    const started = await startReleaseGate({ data: app.data, engine: app.engine }, repo, { mode });
    app.log.info("release gate started", { ...started });
    return { status: 200, body: started };
  } catch (err) {
    if (err instanceof ReleaseGateInputError) return { status: 400, body: { error: err.message } };
    throw err;
  }
});
