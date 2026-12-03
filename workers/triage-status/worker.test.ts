import assert from "node:assert/strict";
import { test } from "node:test";
import { statusResetVars } from "./worker.ts";

// Review r4786502607: entering `recording` after a rejection must reset the rejected take's
// process-scope outputs, or a redo that omits a result field resurrects the rejected video.
test("triage-status: entering recording nulls the previous take's videoUrl/videoSummary", () => {
  assert.deepStrictEqual(statusResetVars("recording"), { videoUrl: null, videoSummary: null });
});

test("triage-status: terminal statuses publish no variables", () => {
  for (const s of ["stale", "failed", "posted"]) assert.deepStrictEqual(statusResetVars(s), {});
});
