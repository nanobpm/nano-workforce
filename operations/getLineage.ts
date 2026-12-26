// GET /app/api/lineage → operationId `getLineage` (issue #245). Project user intent → progress as
// one lineage arc per origin request, so an operator or an external harness can see, in one place,
// that "issue #123 → implementation → PR #45 → converging (round 2) → merged" is a single thread of
// their intent — without opening the DB or joining the tables by hand. Read-only projection over the
// existing record-gateway joins (the same derivation the `lineage_threads` read table is built from).
//
// Optional `root` query param narrows to a single origin's thread (feature_key/plan_key, or a
// self-rooted pr_key for a human/webhook PR). Absent → every thread, active frontier first.
//
// The optional shared-secret guard stays HERE (the runtime does not enforce OpenAPI `security`):
// when NANO_PR_WEBHOOK_SECRET is set, callers must present it via the x-hook-secret header.
import type { DataLayer } from "@nanobpm/urban";
import { listEnvelope, withProcessInstanceKey } from "../app/apiShape.ts";
import { declaredSubmitterOf, submitterOf } from "../app/identity.ts";
import { getLineage, type LineageThread, listLineage } from "../app/lineage.ts";
import { envVar } from "../app/version.ts";
import type { LineageThreadView } from "../nano-generated/api-io.d.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getLineage", async ({ query, req }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getLineage rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const rawRoot = query.root;
  const root = typeof rawRoot === "string" ? rawRoot.trim() : "";
  if (root) {
    const thread = await getLineage(app.data, root);
    const threads = thread ? [lineageWire(app.data, thread)] : [];
    return { status: 200, body: { ...listEnvelope(threads) } };
  }
  const threads = (await listLineage(app.data)).map((t) => lineageWire(app.data, t));
  return { status: 200, body: { ...listEnvelope(threads) } };
});

/** A lineage thread on the wire: the engine key as the canonical `processInstanceKey`, on the
 *  thread and on each of its PRs (#972). */
function lineageWire(data: DataLayer, thread: LineageThread): LineageThreadView {
  // Issue #1189: who submitted the origin request.
  return { ...withProcessInstanceKey(thread), submittedBy: submitterOf(data, { kind: thread.kind, subjectKey: thread.rootRequestKey }),
    declaredAgent: declaredSubmitterOf(data, { kind: thread.kind, subjectKey: thread.rootRequestKey }), prs: thread.prs.map(withProcessInstanceKey) };
}
