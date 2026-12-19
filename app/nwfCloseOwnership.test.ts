import assert from "node:assert/strict";
import { test } from "node:test";
import { holdsNwfCloseOwnership, isNwfRecoveryRunTerminal } from "./nwfCloseOwnership.ts";

const at = "2026-12-16T00:00:00Z";

test("close ownership is released when its run ends", () => {
  assert.equal(holdsNwfCloseOwnership({ nwf_closed_at: at, status: "waiting_merge" }), true);
  for (const s of ["abandoned", "merged", "cancelled", "canceled", "failed"]) {
    assert.equal(holdsNwfCloseOwnership({ nwf_closed_at: at, status: s }), false, `status ${s}`);
    assert.equal(holdsNwfCloseOwnership({ nwf_closed_at: at, status: "waiting_merge", derived_status: s }), false, `derived ${s}`);
  }
  assert.equal(holdsNwfCloseOwnership({ nwf_closed_at: null, status: "waiting_merge" }), false);
  assert.equal(holdsNwfCloseOwnership({ nwf_closed_at: "", status: "waiting_merge" }), false);
});

test("isNwfRecoveryRunTerminal: converged is not terminal (the merge loop runs on it)", () => {
  assert.equal(isNwfRecoveryRunTerminal("converged", null), false);
  assert.equal(isNwfRecoveryRunTerminal(null, "abandoned"), true);
});
