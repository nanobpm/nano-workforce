// POST /app/api/agentic/github-usage → operationId `ingestGithubAgentCalls` (issue #1345). The supervisor's
// `gh` broker (jwulf/c8ctl-plugin-nano) reports the GitHub calls agents make, in batches, so the quota
// panel can attribute agent spend by command, job type and host. The record shape is the wire contract
// `githubUsage.agentCalls` (app/contracts.ts); each record is validated on its own
// (`validateAgentCall`, app/githubUsage.ts) and a bad one is rejected by index WITHOUT breaking the batch.
//
// Authenticated like the other agentic routes: when NANO_AGENTIC_SECRET (falling back to
// NANO_PR_WEBHOOK_SECRET) is set, callers must present it via the x-hook-secret header.
import { ingestAgentCalls } from "../app/githubUsage.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

/** The ingest secret: the agentic secret, else the hook secret (the same fallback the channel uses). */
export function ingestSecret(env: (k: string) => string | null | undefined = envVar): string {
  return env("NANO_AGENTIC_SECRET") || env("NANO_PR_WEBHOOK_SECRET") || "";
}

const SECRET = ingestSecret();

export default defineOperation("ingestGithubAgentCalls", ({ req, body }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("ingestGithubAgentCalls rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const records: unknown = body && typeof body === "object" ? Reflect.get(body, "records") : undefined;
  if (!Array.isArray(records)) return { status: 400, body: { error: "records must be an array" } };
  const { deferred, ...result } = ingestAgentCalls(app.data.source().db, records);
  // Another unit holds a transaction on the shared connection: writing now would join it (and vanish on
  // its rollback), so store nothing and ask the broker to retry rather than report a false accept.
  if (deferred) return { status: 503, body: { error: "busy: retry the batch" } };
  if (result.rejected.length > 0) app.log.warn(`ingestGithubAgentCalls: ${result.rejected.length} record(s) rejected`);
  return { status: 200, body: result };
});
