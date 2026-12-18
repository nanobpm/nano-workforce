// GET /app/api/agent/skill → operationId `getAgentSkill` (ADR 0058/0059 OpenAPI surface, base
// /app/api). Serves the agent skills (SKILL.md, issue #1310): the c8ctl bootstrap by default, or the
// generic `c8ctl nwf` driver skill with `?variant=driver`. See app/agentSkill.ts.
//
// The runtime serializes an operation body as JSON, so the markdown skill is returned as the
// `skill` string field (alongside the app version + the base URL it was fetched from). Any
// `__BASE__` example is rewritten to THIS instance's control-API base (derived from the request).
//
// Read-only. The optional shared-secret guard mirrors /version and /agent: enforced HERE only when
// NANO_PR_WEBHOOK_SECRET is set (the runtime does not enforce OpenAPI `security`).

import { parseSkillVariant, renderAgentSkill } from "../app/agentSkill.ts";
import { resolveApiBase } from "../app/resolveApiBase.ts";
import { buildVersionInfo, envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getAgentSkill", ({ query, req }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getAgentSkill rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const variant = parseSkillVariant(query.variant);
  if (!variant) {
    return {
      status: 400,
      body: { error: "invalid variant", issues: [{ path: "variant", message: "`variant` must be bootstrap or driver" }] },
    };
  }
  const baseUrl = resolveApiBase(req, "agent/skill");
  return {
    status: 200,
    body: {
      format: "markdown",
      appVersion: buildVersionInfo().version,
      generatedAt: new Date().toISOString(),
      baseUrl,
      skill: renderAgentSkill(baseUrl, variant),
    },
  };
});
