// GET /app/api/triage → operationId `getTriage` (issue #1157). The status of one issue-triage run
// (`?issue=owner/repo#N`), or every run newest first. Read-only.
import { parseIssue } from "../app/issueParse.ts";
import { toTriageView, triageTracking } from "../app/triage.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getTriage", async ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getTriage rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const raw = typeof query.issue === "string" ? query.issue.trim() : "";
  if (raw === "") {
    const rows = await triageTracking(app.data).all();
    const runs = rows.map(toTriageView).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { status: 200, body: { runs } };
  }
  const parsed = parseIssue(raw);
  if (!parsed) return { status: 400, body: { error: "could not parse issue (use owner/repo#123 or an issue URL)" } };
  const row = await triageTracking(app.data).get(parsed.planKey);
  if (!row) return { status: 404, body: { error: `no triage run for ${parsed.planKey}` } };
  return { status: 200, body: toTriageView(row) };
});
