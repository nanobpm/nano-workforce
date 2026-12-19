// RESERVED /compute operation `listComputeExecutions` (`d8ctl nwf compute executions`) — owned by issue #1560 (epic #1551).
// Wave-0 scaffold from issue #1557: the route is registered and returns 501 until #1560 implements it
// IN PLACE here (reuse app/computeUsage.ts — computeAuthorized, parseComputeRange, parseComputeFilters).
import { computeAuthorized } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("listComputeExecutions", ({ req }, app) => {
  if (!computeAuthorized(req.headers)) {
    app.log.warn("listComputeExecutions rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  return { status: 501, body: { error: "not implemented: `d8ctl nwf compute executions` (listComputeExecutions) is reserved for issue #1560" } };
});
