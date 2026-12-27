// GET /app/api/run?key=<key> → operationId `getRun` (issue #1054). `d8ctl nwf show <key>`: look up ONE
// run by key — `owner/repo#N` (feature / epic / PR) or a delivery-graph runKey — at ANY stage, so a
// caller no longer filters the whole `/status` list client-side (and can see a feature run before its
// PR exists). The projection lives in app/runLookup.ts and reuses the `/status` row projections.
// Read-only. The optional shared-secret guard mirrors `listActivePrs`.
import { declaredSubmitterOf, submitterOf } from "../app/identity.ts";
import { parseIssue } from "../app/issueParse.ts";
import { parsePr } from "../app/prParse.ts";
import { lookupRun } from "../app/runLookup.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

/** Canonicalize a GitHub PR/issue URL to the stored `owner/repo#N` key (issue #1062): the start doors
 *  admit a URL and store the canonical reference, so a client recovering by the raw submitted value
 *  must still resolve. Only a `github.com/` URL is rewritten — any other value (an `owner/repo#N` key, a
 *  delivery-graph runKey) is looked up verbatim, through the ONE canonical grammars. */
export function canonicalRunKey(key: string): string {
  if (!/github\.com\//i.test(key)) return key;
  return parsePr(key)?.prKey ?? parseIssue(key)?.planKey ?? key;
}

/** Resolve a submitted key: the EXACT key first (an idempotency key is opaque — a delivery-graph
 *  runKey may itself be a URL), then its canonical `owner/repo#N` form as a fallback. */
export async function lookupRunKey<T>(key: string, lookup: (k: string) => Promise<T | null>): Promise<T | null> {
  const exact = await lookup(key);
  if (exact) return exact;
  const canonical = canonicalRunKey(key);
  return canonical === key ? null : lookup(canonical);
}

export default defineOperation("getRun", async ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getRun rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const key = typeof query.key === "string" ? query.key.trim() : "";
  const run = key === "" ? null : await lookupRunKey(key, (k) => lookupRun(app.data, app.engine, k));
  if (!run) return { status: 404, body: { error: `nwf has never tracked a run with key ${key}` } };
  // Issue #1189: who submitted the run (null when auth is disabled or the run predates it).
  const ref = { kind: run.kind, subjectKey: run.key, processKey: run.processInstanceKey };
  // Issue #2024: the declared agent sits beside the verified submitter, never in its place.
  return { status: 200, body: { ...run, submittedBy: submitterOf(app.data, ref), declaredAgent: declaredSubmitterOf(app.data, ref) } };
});
