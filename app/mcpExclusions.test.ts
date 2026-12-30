// Authoring guard for the `x-mcp` MCP tool-exclusion switch (ADR 0067 §2, nano-ide#488 slice 3;
// adopted here as slice 4, issue #567).
//
// The runtime-served MCP surface (`/app/mcp`) projects every non-excluded `openapi.yaml` operation
// into an MCP tool. An operation opts OUT with the `x-mcp` extension — `x-mcp: false` or
// `x-mcp: { exclude: true }`; any other value (or its absence) leaves it exposed. That switch is
// security-relevant: it is the one authoring control that keeps an operator-only door off the
// agent-facing tool surface, so this test pins the intended exclusion set at the spec level.
//
// Derivation over duplication (AGENTS.md): we do NOT re-implement the exclusion rule or the
// path×method walk. We read the projection from the SAME `@nanobpm/urban` walker the runtime MCP
// module builds its live tool list from — `parseSpec` + `collectOperations`, whose `mcpExcluded`
// flag IS `isMcpExcluded` applied at parse time (openapi/spec.ts). This app-side test is therefore
// the authoring assertion that OUR operator doors carry the switch and that no agent-facing
// operation was excluded by accident, checked against the exact rule the runtime honours — no
// second source of truth to drift from it.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { collectOperations, parseSpec } from "@nanobpm/urban/toolkit";
import { assert, assertEquals } from "#test-assert";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SPEC_PATH = join(REPO_ROOT, "openapi.yaml");

// Every operation the runtime projection enumerates, with its `x-mcp` exclusion flag — read from
// the framework walker so this test and the live tool surface can never diverge.
function projectedOperations() {
  return collectOperations(parseSpec(readFileSync(SPEC_PATH, "utf8")));
}

// The operator-only cockpit doors: the staged delivery-graph lifecycle (stage -> dispatch ->
// dismiss) whose approval is a human click in the cockpit (ADR 0005 Decision 7), plus the
// incident-retry remediation door (issue #931) — the human unstick action on an incident-parked
// run. These — and ONLY these — must be excluded from the projected MCP tool surface.
//
// The four acknowledge/dismiss doors joined this set in #980: they exist solely for the cockpit
// pages' Dismiss/Tick-off buttons (an operator filing a terminal row into History), are never
// referenced by the agent guide/runbook, and their withdrawal keeps the serialized tools/list under
// the #715 tractability byte budget.
const EXPECTED_EXCLUDED = [
  "stageDeliveryGraph",
  "dispatchDeliveryGraph",
  // #1061: the one-call compile + stage + dispatch door — operator-only, like dispatch.
  "compileAndDispatchDeliveryGraph",
  "dismissProposal",
  "retryIncident",
  "cancelPrRun",
  // #1320: `nwf lock release` — the operator-only, audited override for a stuck repo-lock holder.
  "releaseRepoLockOperator",
  // #2052: starting a held item past its repo's PR limit is the operator's call.
  "startHeldPrSlot",
  // #2053: whose work goes first while it runs is the operator's call.
  "setRunPriority",
  // #2041: a run held after a restore: what its lost records said is for the operator to judge.
  "listRestoreHolds",
  "resolveRestoreHold",
  "endRestorePending",
  "acknowledgeDone",
  "acknowledgeEpic",
  "acknowledgePr",
  "acknowledgeDeliveryGraph",
  // #1699: the assessment-acceptance door posts a PR marker under the operator's account — operator-only.
  "acceptAssessment",
  // #1151: the Overview "Dismiss selected" bulk door — operator-only, like the per-row doors.
  "acknowledgeBulk",
  // #1731: batch feature start — an operator bulk door over startFeature.
  "startFeatureBatch",
  // #1259: the Follow-ups page Dispatch row action — operator-only, like the per-row doors.
  "dispatchFollowUp",
  // #1057: the run long-poll holds a call for up to 25 min — not a useful MCP tool (agents read getRun).
  "waitRun",
  // #1382: friction outage windows and fix records are operator decisions, not agent tools.
  "addFrictionOutage",
  "markFrictionFixed",
  // #1345: the supervisor gh broker's agent-call ingest — a machine door, not an agent tool.
  "ingestGithubAgentCalls",
  "getComputeAgent",
  "getComputeDeliveries",
  // #1563: the guidance cohort evaluation — an operator report, not an agent tool.
  "getComputeEvaluation",
  // #1707: the test-economics leaderboard — an operator/dashboard report, not an agent tool.
  "getComputeTestEconomics",
  // #364: the Velocity chart's browser read, bucketed by the browser's timezone header — a page door, not an agent tool.
  "getMergesPerDay",
  // #1359: the release gate is a human release decision — operator-only, kept off MCP (tool budget).
  "startReleaseGate",
  // Velocity pipeline-pressure panel's browser read — a page door, not an agent tool.
  "getPipelineSummary",
  // #1824: the supervisor's host-memory ingest (a machine door) and its capacity read (an operator/dashboard report).
  "ingestHostMemorySamples",
  "getHostMemory",
  // #1833: the supervisor's per-host key claim — a machine enrolment door.
];

// A representative set of agent-facing operations that MUST stay exposed as tools — the drive doors
// (submit PR / epic / delivery-graph set), the pure compile/preview doors, and the read/orientation
// surface an agent debugging a wedged instance relies on.
const EXPECTED_EXPOSED = [
  "startConvergenceLoop",
  "startPlanFanout",
  "startEpicSet",
  "compileDeliveryGraph",
  "previewDeliveryGraph",
  "listStagedProposals",
  "listActivePrs",
  "listEscalations",
  "getAgentInstructions",
  "getVersion",
];

test("x-mcp excludes exactly the operator-only delivery-graph lifecycle doors", () => {
  const excluded = projectedOperations()
    .filter((op) => op.mcpExcluded)
    .map((op) => op.operationId)
    .sort();
  assertEquals(excluded, [...EXPECTED_EXCLUDED].sort());
});

test("x-mcp leaves the agent-facing drive/preview/read operations exposed", () => {
  const byId = new Map(projectedOperations().map((op) => [op.operationId, op]));
  for (const id of EXPECTED_EXPOSED) {
    const op = byId.get(id);
    assert(op, `expected operation ${id} to exist in openapi.yaml`);
    assertEquals(op.mcpExcluded, false, `operation ${id} must NOT be x-mcp excluded`);
  }
});

// The operator guide (workflow knowledge) is discoverable over MCP as the projected
// `getAgentInstructions` READ tool — a safe GET, so the runtime projects it as a read tool
// (not `x-mcp`-excluded) on loopback, instance-keyed by the same `resolveApiBase` rewriting
// as its HTTP route. ("Read tool" describes the projected verb, not an auth posture: the
// route still honours the app's optional `x-hook-secret` guard when `NANO_PR_WEBHOOK_SECRET`
// is set.) This is how the guide's prose reaches an MCP agent; the framework separately
// serves its derived system brief as a resource. Pin the projection facts so an accidental
// exclusion (or a verb change that would flip it into a mutation) fails CI.
test("the operator guide is projected as a read tool (GET, not x-mcp excluded) over MCP", () => {
  const op = projectedOperations().find((o) => o.operationId === "getAgentInstructions");
  assert(op, "getAgentInstructions must exist in openapi.yaml");
  assertEquals(op.mcpExcluded, false, "the operator guide must stay exposed over MCP");
  assertEquals(op.method, "get", "the operator guide must be a safe GET so it projects as a read tool");
});
