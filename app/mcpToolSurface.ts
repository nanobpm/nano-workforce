// Canonical source of truth for the workforce MCP tool SURFACE budget and the curated driving
// subset (issue #715, epic #605 "tractable surface").
//
// WHY THIS EXISTS
// ===============
// The runtime-served MCP surface (`/app/mcp`, ADR 0067) projects EVERY non-`x-mcp` `openapi.yaml`
// operation — plus the framework-owned `urban_debug_*` engine tools — into a tool. Measured against
// the deployed surface (issue #715) that is **56 tools / ~79 KB of `tools/list`**: large enough that
// an agent harness (Copilot CLI and others) DEFERS the whole set behind a tool-search gate, and a
// client config of `"tools": ["*"]` imports all 56 eagerly. That is the #605 "tractable surface"
// problem, quantified.
//
// The workforce-side lever is TWO-fold, and both live here as one source of truth:
//
//   1. A **budget** on the full projected surface (count + bytes), so the surface can only ever
//      SHRINK below these ceilings — a new door that pushes it over fails CI (`e2e/mcp-tractability.e2e.ts`).
//      The transport-level count reduction (gating rarely-used framework `urban_debug_*` tools
//      behind a mode) lives in the urban runtime and is tracked upstream (nano-ide#488); this budget
//      pins the workforce-visible number so it cannot regress while that lands.
//   2. A **curated subset** — the tools an agent actually drives/reads with day to day — that a
//      client imports via its MCP-server `"tools"` allowlist INSTEAD of `["*"]`, so the eagerly-loaded
//      set is materially smaller than the full surface and stays under the harness deferral threshold.
//      This is the "documented curated subset" the issue's acceptance allows.
//
// DERIVATION OVER DUPLICATION (AGENTS.md)
// =======================================
// This list is the ONE authored source. `e2e/mcp-tractability.e2e.ts` asserts every name here
// actually projects onto the LIVE `/app/mcp` surface (so a curated entry can never go dead), and
// `scripts/sync-mcp-curated.ts` renders it verbatim into the runbook (`docs/mcp-runbook.md`) — a
// drift test under `npm test` (`scripts/sync-mcp-curated.test.ts`, which CI runs) and
// `npm run sync:mcp-curated:check` both fail on any drift. The served "Connect over MCP" page
// (`pages/mcp.page.json`) carries the concept as prose and points here + at the runbook, so there is
// no second enumerated copy to drift. Never hand-edit the curated `tools` block in the runbook; edit
// HERE and re-run `npm run sync:mcp-curated`.

/**
 * The curated driving/reading subset an MCP client should import via its server entry's `"tools"`
 * allowlist instead of `["*"]`. Grouped by intent in authoring order; the union is what a workforce
 * operator/agent needs to drive work, read status, answer escalations, and triage a wedged instance —
 * WITHOUT eagerly loading the whole 56-tool surface. Every name is asserted to project onto the live
 * surface by `e2e/mcp-tractability.e2e.ts`.
 */
export const CURATED_MCP_TOOLS: readonly string[] = [
  // ── Drive / act ──────────────────────────────────────────────────────────
  "startConvergenceLoop",
  "startPlanFanout",
  "startEpicSet",
  "startFeature",
  "compileDeliveryGraph",
  "previewDeliveryGraph",
  "sequenceIssues",
  "agentCompleteEscalation",
  "completeUserTask",
  "cancelInstance",
  "appendBlackboard",
  "readBlackboard",
  // ── Read / orient ────────────────────────────────────────────────────────
  "getVersion",
  "getAgentInstructions",
  "getAgentGuide",
  "listActivePrs",
  "listStagedProposals",
  "listEscalations",
  "getLineage",
  "getPrHistory",
  // ── Escalation steward (issue #889) ──────────────────────────────────────
  "listAutoResolutions",
  "reviewAutoResolution",
  // ── Engine-truth reads (wedge triage) ────────────────────────────────────
  "urban_debug_search_process_instances",
  "urban_debug_search_element_instance_wait_states",
  "urban_debug_search_incidents",
  "urban_debug_search_variables",
  "urban_debug_search_jobs",
  "urban_debug_instance_state",
  "urban_debug_open_user_tasks",
];

/** The framework-reserved namespace for engine-debug tools (mirrors the runtime's `DEBUG_PREFIX`).
 *  A curated entry with this prefix is a framework tool (not an `openapi.yaml` operation), so the
 *  spec-level unit guard validates it by prefix rather than against the projected operation set. */
export const FRAMEWORK_TOOL_PREFIX = "urban_debug_";

/**
 * Hard CEILING on the projected `tools/list` tool count. The deployed surface measures 56 (issue
 * #715); this budget forbids GROWTH — a new door that pushes the count over fails CI. It is a
 * regression guard, not the reduction itself: the reduction an agent actually experiences comes from
 * importing {@link CURATED_MCP_TOOLS} rather than `["*"]`, and the transport-level shrink of the
 * framework tool family is tracked upstream (nano-ide#488).
 *
 * RAISE PROVENANCE — 60 → 61 (#931): the read-only `listIncidents` door (sibling of
 * `listEscalations`) stays on the surface per the `x-mcp` convention that read/orient doors are
 * exposed; its operator-only remedy `retryIncident` is excluded. Deliberate, documented growth.
 */
/*
 * RAISE PROVENANCE — 61 → 63 (issue 1157): the `startTriage` start door and its `getTriage` status
 * read for the issue-triage process. Agents start/inspect triage like any other run (the x-mcp
 * convention keeps start and read/orient doors exposed). Deliberate, documented growth.
 */
/*
 * RAISE PROVENANCE — 63 → 64 (issue 1182): the read-only `listIntermittentTests` operator-report
 * door. Read/orient doors stay exposed per the x-mcp convention. Deliberate, documented growth.
 */
/*
 * RAISE PROVENANCE — 64 → 66 (issue 1223): the read-only `listUnmanagedPrs` door and its `adoptPr`
 * remedy, so agents can triage open PRs with no convergence loop (orphaned / bot / external) and
 * adopt them — the issue's explicit operator API/MCP acceptance. Deliberate, documented growth.
 */
/*
 * RAISE PROVENANCE — 66 → 67 (issue 1262): the read-only `getCapacitySummary` door (the scriptable
 * read of the velocity/capacity view). Read/orient doors stay exposed per the x-mcp convention.
 * Deliberate, documented growth.
 */
/*
 * RAISE PROVENANCE — 67 → 68 (issue 1345): the read-only `getGithubUsage` door (the scriptable read of
 * the velocity GitHub-quota view). Its sibling ingest door `ingestGithubAgentCalls` is x-mcp excluded.
 * Read/orient doors stay exposed per the x-mcp convention. Deliberate, documented growth.
 */
/*
 * RAISE PROVENANCE — 68 → 71 (PR 1608): the read-only compute-usage doors `getComputeSummary`,
 * `getComputeBreakdown` and `getComputeStatus` (agent-visible via d8ctl, so not x-mcp excluded).
 * Read/orient doors stay exposed per the x-mcp convention. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 71 → 72 (issue 1320): the read-only `listRepoLocks` door (`nwf lock status`).
 * Its operator override `releaseRepoLockOperator` is x-mcp excluded. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 72 → 73 (issue 1558): the read-only `getComputeDelivery` door (one delivery's
 * compute attribution). Its siblings `getComputeDeliveries`/`getComputeAgent` are x-mcp excluded
 * (operator/dashboard reads). Deliberate, documented growth.
 * RAISE PROVENANCE — 73 → 74 (issue 1498): the read-only `getConflictHotspots` door (the scriptable
 * read of the velocity conflict-hotspot view). Read/orient doors stay exposed per the x-mcp
 * convention. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 74 → 75 (issue 1561): the read-only `getComputeGuidance` door (repository
 * command cost profiles, agent-visible via d8ctl, so not x-mcp excluded). Read/orient doors stay
 * exposed per the x-mcp convention. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 75 → 77 (issue 1581): the agent-facing issue-dependency intent doors
 * `planDeliveryIntent` (pure plan) and `stageDeliveryIntent` (stage only; dispatch stays operator-only).
 * Agent-facing drive/preview doors stay exposed per the x-mcp convention (an x-mcp-excluded op must be
 * operator-audience). Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 77 → 78 (issue 1703): the read-only `listStewardEligibility` door (why each
 * open escalation is or is not eligible for the escalation steward). Read/orient doors stay exposed
 * per the x-mcp convention. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 78 → 79 (issue 1560): the read-only `listComputeExecutions` door (the
 * individual commands behind a compute aggregate, agent-visible via d8ctl `compute executions`, so
 * not x-mcp excluded). Read/orient doors stay exposed per the x-mcp convention. Deliberate,
 * documented growth.
 *
 * RAISE PROVENANCE — 79 → 81 (issue 1291): batch dispatch, the stage-only `startBatch` door and its
 * `getBatch` read (waves and edge reasons). Agents turn a set of issues into one staged graph with them.
 */
export const MCP_TOOL_COUNT_BUDGET = 81;

/**
 * Hard CEILING on the serialized byte size of the full `tools/list` payload (the schema bytes a
 * client must parse). The deployed surface measures ~78,962 bytes (issue #715); this ceiling forbids
 * meaningful growth so a fat new schema cannot silently re-inflate the surface past the harness
 * deferral point.
 *
 * RAISE PROVENANCE — 84_000 → 84_500 (#744): the proxy-safe single-stream transcript read adds two
 * input-schema properties (`stream`/`from`) to `listAgenticTranscripts` plus one summary line on
 * each of the two transcript tools, keeping the `?stream=` form discoverable from the tool surface
 * alone (measured +219 bytes serialized, 83,824 → 84,043 — over the old ceiling's 176-byte
 * headroom). Deliberate, documented growth — not schema fat.
 *
 * RAISE PROVENANCE — 84_500 → 86_500 (#745/#747, umbrella #746): the engine-native agent-history
 * read surface adds two GET tools — `listAgentInstances` and `getAgentInstanceHistory` — that read
 * the durable AgentInstance / AgentHistory channels for wedge triage (kept on the surface per the
 * `x-mcp` convention that read/orient doors stay exposed; only operator-only control doors are
 * excluded, see app/mcpExclusions.test.ts). Measured +1,846 bytes serialized (84,043 → 85,889 —
 * over the old ceiling's 457-byte headroom). Deliberate, documented growth — not schema fat.
 *
 * RAISE PROVENANCE — 86_500 → 87_000 (#802): the worker-harness protocol surface adds
 * `harnessProtocol`/`harnessStale` observability fields to the `enrolAgenticWorker`,
 * `getAgenticSupply`, and registry read schemas (plus the `StaleWorker` leaf) so an operator can spot
 * and drain a stale harness from the tool surface alone. Measured 86,509 bytes serialized — 9 over the
 * old ceiling's headroom. Deliberate, documented growth — not schema fat.
 *
 * RAISE PROVENANCE — 87_000 → 87_500 (#826): the per-run `humanApproval` start option on both
 * `startFeature` body variants (`FeatureStartByIssue`/`FeatureStartByUrl`) — the Feature tab's
 * "Human approval before merge" checkbox. Measured 87,293 bytes serialized (86,862 → 87,293 — over
 * the old ceiling's 138-byte headroom). Deliberate, documented growth — not schema fat.
 *
 * RAISE PROVENANCE — 87_500 → 88_000 (#857): the `pr`-kind probe now also accepts a GitHub PR URL
 * (`https://github.com/owner/repo/pull/123`) alongside the `owner/repo#123` shorthand, so the shared
 * `target` description in `openapi.yaml` documents the new accepted handle. Measured 87,559 bytes
 * serialized (87,497 → 87,559 — over the old ceiling's 3-byte headroom). Deliberate, documented
 * growth of a real new accepted input format — not schema fat.
 *
 * RAISE PROVENANCE — 88_000 → 89_500 (#889): the opt-in escalation steward adds two read/review
 * tools — `listAutoResolutions` (the Auto-resolutions read, with the `AutoResolution` record schema)
 * and `reviewAutoResolution` (dismiss/intervene) — plus the `autoResolveEscalations` opt-in field on
 * the start bodies. Measured 88,866 bytes serialized (over the old ceiling's 866-byte headroom).
 * Deliberate, documented growth of a real new reviewable-record surface — not schema fat.
 *
 * RAISE PROVENANCE — 89_500 → 91_000 (#889 review): ten `openapi.yaml` descriptions that reference
 * `(issue #889)` were unquoted plain scalars, so the `#` comment marker silently truncated each at
 * `(issue` — the projected MCP schemas carried the cut text. Quoting them restores the full,
 * intended description text (a correctness fix, not new surface). Measured 90,420 bytes serialized
 * (over the old ceiling's 920-byte headroom). Deliberate, documented growth of restored description
 * text — not schema fat.
 *
 * RAISE PROVENANCE — 91_000 → 92_000 (#931): the read-only `listIncidents` tool (engine-incident
 * liveness sibling of `listEscalations`) plus the `incident` field on the status row schemas.
 * Measured 91,069 bytes serialized (over the old ceiling's headroom). Deliberate, documented growth
 * of a real new read surface — not schema fat.
 *
 * RAISE PROVENANCE — 92_000 → 93_000 (#970): quoting summaries/descriptions containing ' #' so YAML
 * no longer truncates them at the comment marker restores their full text. Measured 92,734 bytes
 * serialized. Deliberate, documented growth of restored description text — not schema fat.
 *
 * RAISE PROVENANCE — 93_000 → 95_000 (#997): the first-class `issue` readiness wait-probe kind adds
 * the `issue` enum value, the `issueState` option, and its target wording to the three inlined probe
 * schemas. Measured 94,057 bytes serialized. Deliberate, documented growth of a real new probe kind.
 *
 * RAISE PROVENANCE — 95_000 → 96_000 (#1060): server-side filter query params (`kind`, `repo`,
 * `key`, `status`, `hasEscalation`, `updatedSince`) on `listActivePrs` and `listEscalations`.
 * Measured 95,273 bytes serialized. Deliberate, documented growth of a real new read surface.
 *
 * RAISE PROVENANCE — 96_000 → 97_000 (#1055): the read-only `getDeliveryGraphRun` per-node progress
 * tool (`DeliveryGraphRunProgress` / `DeliveryGraphNodeProgress` schemas). Measured 96,089 bytes
 * serialized. Deliberate, documented growth of a real new read surface — not schema fat.
 *
 * RAISE PROVENANCE — 97_000 → 98_000 (#1133): the opt-in `autoAcceptAfterRounds` start option on the
 * convergence-loop and feature start tools (description trimmed to its essentials). Measured 97,823
 * bytes serialized. Deliberate, documented growth of a real new start option — not schema fat.
 *
 * RAISE PROVENANCE — 98_000 → 99_000 (#1160): the per-run `agentSlaTimeout` start option on the
 * convergence-loop and feature start tools plus the echoed `EffectiveSettings.agentSla` (descriptions
 * trimmed to essentials). Measured 98,463 bytes serialized. Deliberate growth of a real start option.
 *
 * RAISE PROVENANCE — 99_000 → 100_000 (issue 1157): the `startTriage`/`getTriage` doors, the
 * `triage-review` answer variant on `completeUserTask`, and the `triage` kind on `listEscalations`.
 * Combined with the #1160 growth, measured 99,504 bytes serialized. Deliberate, documented growth
 * of a new process surface.
 *
 * RAISE PROVENANCE — 100_000 → 101_000 (issue 1223): the read-only `listUnmanagedPrs` door and its
 * `adoptPr` remedy (see MCP_TOOL_COUNT_BUDGET). Measured 100,785 bytes serialized. Deliberate,
 * documented growth of a new operator surface — not schema fat.
 *
 * RAISE PROVENANCE — 101_000 → 102_000 (issue 1262): the read-only `getCapacitySummary` door (see
 * MCP_TOOL_COUNT_BUDGET). Measured 101,470 bytes serialized. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 102_000 → 102_800 (issue 1345): the read-only `getGithubUsage` door (see
 * MCP_TOOL_COUNT_BUDGET). Measured 102,306 bytes serialized. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 102_800 → 104_000 (issue 1259): the `dispatchFollowUp` operation for
 * harvested agent-filed follow-ups, on top of #1345. Measured 103,457 bytes serialized.
 * Deliberate, documented growth of a new operator surface.
 */
/*
 * RAISE PROVENANCE — 102_800 → 103_600 (issue 1375): the optional `probeTimeout` input on the
 * `start_feature` door (an operator-set bound for every readiness probe). Measured 103,405 bytes
 * serialized. Deliberate, documented growth of an existing door's contract.
 */
/*
 * RAISE PROVENANCE — 104_000 → 105_000 (issues 1259 + 1375 combined): both the `dispatchFollowUp`
 * operation and the `probeTimeout` input. Deliberate, documented growth.
 */
/*
 * RAISE PROVENANCE — 105_000 → 107_500 (PR 1608): the three read-only compute-usage doors (see
 * MCP_TOOL_COUNT_BUDGET). Measured 106,716 bytes serialized. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 107_500 → 109_000 (issue 1320): the `listRepoLocks` read door and its response
 * description.
 *
 * RAISE PROVENANCE — 109_000 → 109_600 (issue 1558): the read-only `getComputeDelivery` door (see
 * MCP_TOOL_COUNT_BUDGET). Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 109_600 → 111_100 (issue 1498): the read-only `getConflictHotspots` door (see
 * MCP_TOOL_COUNT_BUDGET). Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 111_100 → 114_200 (issue 1581): the two intent doors `planDeliveryIntent` /
 * `stageDeliveryIntent` (see MCP_TOOL_COUNT_BUDGET). Measured 113,696 bytes serialized. Deliberate,
 * documented growth.
 *
 * RAISE PROVENANCE — 114_200 → 114_600 (issue 1359): the release gate's `release-approval`
 * escalation-answer variant and the `release` subject kind on the escalation doors (the
 * `startReleaseGate` door itself is MCP-excluded). Measured 114,374 bytes serialized. Deliberate,
 * documented growth.
 *
 * RAISE PROVENANCE — 114_600 → 114_800 (issue 1703): the read-only `listStewardEligibility` door
 * (see MCP_TOOL_COUNT_BUDGET). Measured 114,208 bytes serialized. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 114_800 → 115_000 (issue 1726): the `@nanobpm/urban` 0.110 → 0.112 bump (needed
 * for the manifest `agentic.mode` key) changes the runtime's tool projection by a few bytes with no
 * app-side schema change. Measured 114,808 bytes serialized. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 115_000 → 116_200 (issue 1560): the read-only `listComputeExecutions` door
 * (see MCP_TOOL_COUNT_BUDGET). Measured 115,967 bytes serialized. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 116_200 → 117_800 (issue 1291): the `startBatch` / `getBatch` doors (see
 * MCP_TOOL_COUNT_BUDGET). Measured 117,561 bytes serialized. Deliberate, documented growth.
 *
 * RAISE PROVENANCE — 117_800 → 119_000 (issue 2053): the optional `priority` input on every start door
 * (no new tool), its description kept short. Measured 118,737 bytes serialized. Deliberate, documented growth.
 */
export const MCP_SURFACE_BYTES_BUDGET = 119_000;

/**
 * The eagerly-loaded curated subset MUST stay materially smaller than the full surface — otherwise it
 * is not "tractable". This ceiling pins the curated set at roughly half the full count so a creeping
 * curation cannot quietly grow back toward `["*"]`.
 */
export const CURATED_MCP_TOOLS_BUDGET = 30;

/**
 * The per-call budget (ms) a heavy tool (synchronous BPMN layout — `compileDeliveryGraph` /
 * `previewDeliveryGraph` / `sequenceIssues`) must complete within so a cold call does not exceed a
 * typical MCP client's request timeout and `-32001` (issue #715 gap 4). Measured cold at ~0.5 s in
 * the hermetic harness; the 4 s ceiling leaves generous headroom while still failing loudly if a
 * heavy door regresses into a multi-second stall.
 */
export const HEAVY_TOOL_BUDGET_MS = 4_000;
