// POST /app/api/agentic/host-memory → operationId `ingestHostMemorySamples` (issue #1824). A worker host's
// supervisor (jwulf/c8ctl-plugin-nano) reports simultaneous host measurements in `hostMemory.v1` batches
// (wire contract in app/contracts.ts) so Velocity Capacity can show host memory pressure, sampled
// concurrent worker RSS and swap per host. Each sample is validated on its own (app/hostMemory.ts).
//
// Worker-authenticated, never an operator credential: the caller must present the agentic ingest secret
// (NANO_AGENTIC_SECRET, falling back to NANO_PR_WEBHOOK_SECRET — the secret workers already hold) via
// x-hook-secret, AND its operator-provisioned per-host key (`npm run host-key:issue`) via x-host-key (issue #1833). Every
// sample must be for the key's host. Unlike the read doors this one FAILS CLOSED: with no secret
// configured, or no valid host key, nothing is stored.
import { authenticateHostKey, HOST_KEY_HEADER } from "../app/hostIdentity.ts";
import { HOST_MEMORY_MAX_BATCH, ingestHostMemorySamples } from "../app/hostMemory.ts";
import { defineOperation } from "../nano-generated/operations.ts";
import { ingestSecret } from "./ingestGithubAgentCalls.ts";

const SECRET = ingestSecret();

export default defineOperation("ingestHostMemorySamples", ({ req, body }, app) => {
  if (!SECRET || req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("ingestHostMemorySamples rejected: missing/invalid ingest secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const db = app.data.source().db;
  const host = authenticateHostKey(db, req.headers.get(HOST_KEY_HEADER));
  if (host === null) {
    app.log.warn("ingestHostMemorySamples rejected: missing/unknown host key");
    return { status: 401, body: { error: "unauthorized: a valid x-host-key is required" } };
  }
  const samples: unknown = body && typeof body === "object" ? Reflect.get(body, "samples") : undefined;
  if (!Array.isArray(samples)) return { status: 400, body: { error: "samples must be an array" } };
  if (samples.length > HOST_MEMORY_MAX_BATCH) return { status: 400, body: { error: `at most ${HOST_MEMORY_MAX_BATCH} samples per batch` } };
  const { deferred, ...result } = ingestHostMemorySamples(db, samples, Date.now(), host);
  if (deferred) return { status: 503, body: { error: "busy: retry the batch" } };
  if (result.rejected.length > 0) app.log.warn(`ingestHostMemorySamples: ${result.rejected.length} sample(s) rejected`, { host });
  return { status: 200, body: result };
});
