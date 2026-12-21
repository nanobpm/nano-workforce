// POST /app/api/agentic/host-key → operationId `issueHostKey` (issue #1833). A worker host's supervisor
// claims its per-host identity key once, at enrolment, and then presents it (x-host-key) on every
// hostMemory ingest so it can only report samples for its own host (app/hostIdentity.ts).
//
// Worker-authenticated and fail-closed like the ingest door (x-hook-secret = the agentic ingest secret).
// The host must be an enrolled worker host. Trust on first claim: a host that already holds a key answers
// 409 until an operator revokes it (`npm run host-key:revoke`), so the shared secret alone cannot take
// over another host's identity.

import { inOwnTransaction } from "../app/githubUsage.ts";
import { issueHostKey } from "../app/hostIdentity.ts";
import { isEnrolledHost, isHostToken } from "../app/hostMemory.ts";
import { defineOperation } from "../nano-generated/operations.ts";
import { ingestSecret } from "./ingestGithubAgentCalls.ts";

const SECRET = ingestSecret();

export default defineOperation("issueHostKey", ({ req, body }, app) => {
  if (!SECRET || req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("issueHostKey rejected: missing/invalid ingest secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const host: unknown = body && typeof body === "object" ? Reflect.get(body, "host") : undefined;
  if (!isHostToken(host)) return { status: 400, body: { error: "host must be a host name token" } };
  const db = app.data.source().db;
  const nowMs = Date.now();
  if (!isEnrolledHost(db, host, nowMs)) return { status: 403, body: { error: `host ${host} is not an enrolled worker host` } };
  const r = inOwnTransaction(db, () => issueHostKey(db, host, nowMs));
  if (!r.ran) return { status: 503, body: { error: "busy: retry" } };
  if (!r.value.ok) {
    app.log.warn("issueHostKey refused: host already holds a key", { host });
    return { status: 409, body: { error: `host ${host} already holds a key; an operator must revoke it first` } };
  }
  app.log.info("issueHostKey issued", { host });
  return { status: 200, body: { host, key: r.value.key } };
});
