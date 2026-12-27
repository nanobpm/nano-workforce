// GET /app/api/batch → operationId `getBatch` (`nwf batch status`, issue #1291). One batch run with its
// waves, the reason for every edge and the predicted footprints (`?run=`), or the latest runs. Read-only.
import { listBatches, readBatch } from "../app/batchDispatch.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getBatch", async ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getBatch rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const runId = typeof query.run === "string" ? query.run.trim() : "";
  if (runId === "") return { status: 200, body: { runs: await listBatches(app.data) } };
  const run = await readBatch(app.data, runId);
  return run ? { status: 200, body: run } : { status: 404, body: { error: `no batch run ${runId}` } };
});
