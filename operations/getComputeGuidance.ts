// RESERVED /compute operation `getComputeGuidance` (`d8ctl nwf compute guidance`) — owned by issue #1561 (epic #1551).
// Wave-0 scaffold from issue #1557: the route is registered and returns 501 until #1561 implements it
// IN PLACE here (reuse app/computeUsage.ts — computeAuthorized, parseComputeRange, parseComputeFilters).
import { computeAuthorized } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("getComputeGuidance", ({ req }, app) => {
  if (!computeAuthorized(req.headers)) {
    app.log.warn("getComputeGuidance rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  return { status: 501, body: { error: "not implemented: `d8ctl nwf compute guidance` (getComputeGuidance) is reserved for issue #1561" } };
});
