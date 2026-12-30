// Code-first (`defineFlow`) ports of the hand-authored nano-workforce BPMN
// goldens in `resources/processes/*.bpmn`, for epic nanobpm/nano-ide#314 (S5,
// sub-issue #320). Each port must derive a BPMN model that is STRUCTURALLY equal
// to its golden under the S0 derivation-parity harness
// (`@nanobpm/workflow/test-support` — `normalize` / `assertDerivationParity`),
// proving the code-first and model-first representations agree.
//
// STATUS (per the human decision on the nano-ide#320 escalation — (c)+(a): land
// the structurally-derivable goldens at full whole-model parity, park the rest
// pending an upstream construct, and do NOT relax to node-surface parity):
//
//   • EVERY golden is currently `blockedReason`-parked, in THREE distinct
//     classes, each awaiting an upstream `@nanobpm/workflow` (nano-ide) construct
//     + re-release — never a golden edit and never relaxed acceptance:
//
//     (1) MULTI top-level start/end (spine-demo, readiness-gate, feature,
//         merge-loop, plan-fanout, delivery-human). `@nanobpm/workflow` derives EXACTLY
//         ONE `<bpmn:startEvent id="Start">` + ONE `<bpmn:endEvent id="End">`,
//         converging every dangler into that single end (see `Compiler.compile`
//         in the package's `declarative.ts`). Needs a terminal/explicit-end
//         (+ multi-start) construct.
//
//     (2) ARBITRARY control-flow graph (convergence-loop). Single start/end —
//         so it clears class (1) — but its topology is NOT expressible with the
//         structured-only builder (`loop`/`switch`/`branch`), empirically proven
//         (see `derivation-parity.test.ts`): its loop head `capture-head` is a
//         serviceTask that MERGES seven back-edges directly (in=7), whereas
//         `loop()` always inserts an exclusive-gateway loop head (the task stays
//         in=1); `gw-status` is a single exclusive gateway with FOUR
//         heterogeneous-condition out-edges (two `=x = "v"`, one complex boolean,
//         one default) which no `switch`/`branch` emits; and `gw-escalated` is a
//         single gateway that is simultaneously a six-way merge and a two-way
//         split. Single start/end is necessary but NOT sufficient. Needs an
//         arbitrary-graph / explicit-join (named-target) builder — a SUPERSET of
//         the class-(1) gap.
//
//     (3) ENGINE-NATIVE AGENT-TASK MARKER (retro). `retro` clears BOTH classes
//         above and WAS a green whole-model parity port: its single start/end,
//         linear pipeline, `deviations?` branch, userTask, data envelopes, prompt
//         bindings and general `io` mappings all derive faithfully — the complete
//         port is still authored below, and `derivation-parity.test.ts` proves it
//         differs from its golden by NOTHING but the marker. Issue #745 then added
//         `<zeebe:agentDefinition agentType="external" />` to every prompt-bearing
//         `senior:*` task (a marker `app/agentic/vocab/agent-marker.test.ts`
//         requires, so the golden cannot drop it), and the published compiler
//         cannot emit it: `task()` accepts only `{ jobType, prompt, io }`, and no
//         `agentDefinition`/`agentType` appears anywhere in
//         `@nanobpm/workflow@0.14.0`. Needs an agent-marker option on `task()`.
//
// A resumed run flips any parked model to a real `flow` once the corresponding
// upstream construct lands and `@nanobpm/workflow` is bumped to carry it.

import { ESCALATION_CANDIDATE_GROUPS_FEEL } from "../../app/escalationAssignee.ts";
import { type DeclarativeFlow, defineFlow, envelope } from "@nanobpm/workflow";

/** One model's port entry: the golden basename plus EITHER the derived flow
 *  (when it can be reproduced) OR the reason it is blocked — never both and never
 *  neither. Modelled as a discriminated union so a partial/contradictory entry
 *  (both `flow` and `blockedReason`, or neither) fails to compile. */
export type PortEntry =
  | {
      /** The golden model basename under `resources/processes/<model>.bpmn`. */
      readonly model: string;
      /** The derived `defineFlow` — a structurally-faithful port exists. */
      readonly flow: DeclarativeFlow;
      readonly blockedReason?: never;
    }
  | {
      /** The golden model basename under `resources/processes/<model>.bpmn`. */
      readonly model: string;
      readonly flow?: never;
      /** Why whole-model parity is not yet achievable — precisely. */
      readonly blockedReason: string;
    };

// ── retro (PARKED — class 3: agent-task marker; the port is otherwise COMPLETE) ─
// retro is a single-start/single-end model: a linear gather → conformance →
// record-conformance agent pipeline, a `deviations?` exclusive gateway guarding a
// conformance-escalation subgraph (nano-workforce #355/#356), then a shared
// synthesize → record tail. Every element ports with the stock builder:
// `w.task`+envelopes for the data-envelope service tasks, `w.task`+prompt for the
// two agent tasks (`senior:conformance`, `senior:retro`), `w.branch` for the
// `deviations?` gateway, `w.human` for the `conformance-escalation` userTask, and
// — since @nanobpm/workflow@0.13.0 landed the general service-task `io` construct
// (nano-ide#405) — `w.task`+`io` for `record-conformance-ack`'s general
// <zeebe:ioMapping> (inputs `=planKey`→planKey and
// `=if (is defined(note)) then note else null`→note).
//
// The port below is therefore kept WHOLE and exported, not deleted: it is a
// faithful whole-model derivation whose ONLY divergence from the golden is the
// `<zeebe:agentDefinition agentType="external" />` marker issue #745 added to the
// two `senior:*` tasks (class 3 above). `derivation-parity.test.ts` asserts that
// divergence is exactly the marker, so the moment upstream `task()` grows an
// agent-marker option this diagnostic fires and the model is un-parked by
// threading `retroFlow` back into its PORTS entry — a one-line change, with the
// port already proven correct rather than re-authored from scratch.

/** The typed data envelopes retro's non-agent service tasks lift into the model
 *  (`nano:shape` + `io.nanobpm.dataEnvelope.in`), matching the golden's shapes. */
const RetroGatherIn = envelope("RetroGatherIn", { planKey: "string" });
const RetroRecordIn = envelope("RetroRecordIn", {
  planKey: "string",
  retroLearnings: { type: "integer", optional: true },
  status: { type: "string", optional: true },
  pr: { type: "string", optional: true },
  summary: { type: "string", optional: true },
});
const ConformanceRecordIn = envelope("ConformanceRecordIn", {
  planKey: "string",
  status: { type: "string", optional: true },
  commentUrl: { type: "string", optional: true },
  slicesMet: { type: "integer", optional: true },
  slicesReduced: { type: "integer", optional: true },
  slicesNotVerified: { type: "integer", optional: true },
  deviationsRaised: { type: "integer", optional: true },
  deviationsUnraised: { type: "integer", optional: true },
  hasDeviations: { type: "boolean", optional: true },
  summary: { type: "string", optional: true },
});

/** The tag of the current entry into an agent's work; the golden's SLA-arm step advances the sequence. */
const attemptTag = (id: string) =>
  `="${id}#" + string(if (is defined(agentAttemptSeq) and agentAttemptSeq != null) then agentAttemptSeq else 0)`;
/** An agent task's allowlisted result (issue #890): null-seeded locals plus explicit outputs, tagged with
 *  the attempt its consumers bridge the reserved result envelope from. */
const agentIo = (id: string, fields: readonly string[]) => ({
  // Issue #2039: `resumeFromCheckpoint` is task-local, never an earlier run's process-scoped checkpoint.
  input: [{ source: "=null", target: "resumeFromCheckpoint" }, { source: attemptTag(id), target: "pushEvidenceAttempt" }, ...fields.map((f) => ({ source: "=null", target: f }))],
  output: fields.map((f) => ({ source: `=${f}`, target: f })),
});
const bridged = (id: string) => ({ source: attemptTag(id), target: "agentResultAttempt" });

/** The code-first port of `resources/processes/retro.bpmn` — complete but for the
 *  class-3 agent-task marker, so it is exported for the parity diagnostic that
 *  pins the divergence to exactly that marker (and parked in PORTS below). */
export const retroFlow: DeclarativeFlow = defineFlow(
  "retro",
  {
    gather: { in: RetroGatherIn },
    "record-conformance": { in: ConformanceRecordIn },
    record: { in: RetroRecordIn },
  },
  (w) => {
    w.task("gather", { jobType: "pr.retro-gather" });
    w.task("conformance", {
      jobType: "senior:conformance",
      prompt: { resourceId: "prompts/conformance.md", bindingType: "latest", append: "=conformanceDigest" },
      io: agentIo("conformance", [
        "status", "commentUrl", "slicesMet", "slicesReduced", "slicesNotVerified", "deviationsRaised",
        "deviationsUnraised", "hasDeviations", "summary", "friction",
      ]),
    });
    w.task("record-conformance", {
      jobType: "pr.conformance-record",
      // The golden pins both SLA-mode control flags to `=false` on this NORMAL-path recorder
      // (round-7 review, PR #864): the flags share the external conformance agent's result
      // namespace, so a hoisted agent output must never select the SLA/preserve branch. It also
      // pins `agentSlaJobType` to `=null` (PR #881 review r4214170285) so a hoisted agent-supplied
      // marker can never select the SLA escalation builder. The port reproduces those pins so the
      // parity diagnostic's only residual is the class-3 marker + SLA boundaries.
      io: {
        input: [
          { source: "=false", target: "agentSlaElapsed" },
          { source: "=false", target: "preserveConformance" },
          { source: "=null", target: "agentSlaJobType" },
          bridged("conformance"),
        ],
      },
    });
    w.branch("hasDeviations = true", {
      then: (b) => {
        b.human("conformance-escalation", {
          form: "conformance-escalation",
          candidateGroups: ESCALATION_CANDIDATE_GROUPS_FEEL,
        });
        b.task("record-conformance-ack", {
          jobType: "pr.conformance-ack",
          io: {
            input: [
              { source: "=planKey", target: "planKey" },
              { source: "=if (is defined(note)) then note else null", target: "note" },
            ],
            // #915: clear the consumed note so a repeat conformance review opens blank.
            output: [{ source: "=null", target: "note" }],
          },
        });
      },
    });
    w.task("synthesize", {
      jobType: "senior:retro",
      prompt: { resourceId: "prompts/retro.md", bindingType: "latest", append: "=retroDigest" },
      io: agentIo("synthesize", ["status", "summary", "pr", "branch", "processObservations", "friction"]),
    });
    w.task("promote-pr", { jobType: "pr.retro-promote-pr", io: { input: [bridged("synthesize")] } });
    w.task("record", { jobType: "pr.retro-record", io: { input: [bridged("synthesize")] } });
  },
);

/** The single-top-level-end/start compiler limitation, reused as the
 *  `blockedReason` for every golden that has more than one top-level start
 *  and/or end event. */
const MULTI_START_END_BLOCK =
  "blocked: the published @nanobpm/workflow compiler derives a single top-level start/end and " +
  "converges all danglers into one <endEvent id=\"End\">; this golden has " +
  "multiple top-level start and/or end events, which the published compiler " +
  "cannot reproduce. Awaits an upstream terminal/explicit-end (+ multi-start) " +
  "construct in @nanobpm/workflow (nano-ide).";

/** The engine-native AgentTask marker limitation (issue #745), the `blockedReason`
 *  for a golden whose ONLY underivable feature is `<zeebe:agentDefinition
 *  agentType="external" />` on its agent service tasks. */
const AGENT_MARKER_BLOCK =
  "blocked (agent-task marker): single top-level start/end and a fully " +
  "structured topology, so this golden derives EXCEPT for the " +
  "<zeebe:agentDefinition agentType=\"external\" /> marker issue #745 added to " +
  "its prompt-bearing senior:* tasks — a marker the published compiler cannot " +
  "emit (task() accepts only { jobType, prompt, io }, and no agentDefinition " +
  "appears anywhere in @nanobpm/workflow@0.14.0). The golden cannot drop the " +
  "marker: app/agentic/vocab/agent-marker.test.ts is a defect-class guard " +
  "requiring it on every deployed prompt-bearing agent task. Proven in the test " +
  "suite — the complete port (retroFlow, still authored here) differs from the " +
  "golden by nothing else. Awaits an agent-marker option on task() upstream in " +
  "@nanobpm/workflow (nano-ide); flip this entry back to `flow: retroFlow` when " +
  "it lands.";

/** All ports, keyed by model, in the epic's stated authoring order. */
export const PORTS: readonly PortEntry[] = [
  { model: "retro", blockedReason: AGENT_MARKER_BLOCK },
  {
    model: "spine-demo",
    blockedReason: `${MULTI_START_END_BLOCK} (spine-demo: 1 start, 2 ends)`,
  },
  {
    model: "readiness-gate",
    blockedReason: `${MULTI_START_END_BLOCK} (readiness-gate: 1 start, 5 ends)`,
  },
  {
    model: "feature",
    blockedReason: `${MULTI_START_END_BLOCK} (feature: 2 starts, 2 ends)`,
  },
  {
    model: "convergence-loop",
    blockedReason:
      "blocked (multi-start/end + arbitrary control-flow graph): since issue #976 it carries " +
      "TWO top-level starts (the none start the API uses + the `start-convergence-loop` MCP tool " +
      "message start) and two ends (the loop's `End` + the MCP starter's terminate `EndMcp`), " +
      "which the published @nanobpm/workflow compiler (a single top-level start/end) cannot " +
      "reproduce; and its topology is not expressible with the published @nanobpm/workflow's " +
      "structured-only builder (loop/switch/branch). Proven in the test suite: " +
      "the loop head `capture-head` is a serviceTask that merges 8 back-edges " +
      "directly (in=8: f_start, f_reviewLoop, f_answerLoop, the #786 husk " +
      "auto-retry f_huskRetry, the #796 bounded auto-ack re-entry " +
      "f_ackRetry, the #826 merge-approval change request f_revise, and the #1252 " +
      "GitHub-transient retry f_captureRetry, and the #791 review-wait " +
      "timeout reconcile f_reviewReconciledLoop), but " +
      "loop() always inserts an exclusive-gateway head " +
      "(task stays in=1); `gw-status` is one gateway with 4 heterogeneous-" +
      "condition out-edges (no switch/branch emits that); `gw-escalated` is one " +
      "gateway that is at once an 8-way merge and a 2-way split. Awaits an " +
      "arbitrary-graph / explicit-join (named-target) builder upstream in " +
      "@nanobpm/workflow (nano-ide) — a superset of the multi-start/end gap.",
  },
  {
    model: "merge-loop",
    blockedReason: `${MULTI_START_END_BLOCK} (merge-loop: 1 start, 2 ends)`,
  },
  {
    model: "plan-fanout",
    blockedReason: `${MULTI_START_END_BLOCK} (plan-fanout: 3 starts, 3 ends)`,
  },
  {
    model: "delivery-human",
    blockedReason: `${MULTI_START_END_BLOCK} (delivery-human: 1 start, 2 ends)`,
  },
  {
    model: "friction-sweep",
    blockedReason: `${MULTI_START_END_BLOCK} (friction-sweep: 1 start, 2 ends)`,
  },
  {
    model: "issue-triage",
    blockedReason: `${MULTI_START_END_BLOCK} (issue-triage: 1 start, 3 ends; also an event-based gateway, which defineFlow cannot express)`,
  },
  {
    model: "batch-plan",
    blockedReason: `${MULTI_START_END_BLOCK} (batch-plan: 1 start, 2 ends)`,
  },
  {
    model: "implement-cell",
    blockedReason:
      "blocked (call activity + multi-end): the published @nanobpm/workflow " +
      "builder emits neither a `callActivity` (this cell delegates escalation to " +
      "`human-escalation` via `zeebe:calledElement`) nor multiple top-level ends " +
      "(implement-cell: 1 start, 1 end but a call-activity body); a shared ADR 0006 " +
      "S4 fine-grained cell composed into feature/plan-fanout by callActivity.",
  },
  {
    model: "agent-work-sla",
    blockedReason:
      "blocked (timer-headed loop): a hand-authored shared work-SLA cell (issue #1814) called by " +
      "every delivery-graph agent node. Single top-level start/end, but its loop head is the " +
      "`sla-check-timer` intermediate timer catch event, which merges the start edge and the " +
      "`expired?` gateway's default back-edge directly (in=2). The published @nanobpm/workflow " +
      "builder has no intermediate timer catch node, and loop() always inserts an " +
      "exclusive-gateway loop head. Awaits a timer-catch node and an explicit-join " +
      "(named-target) builder upstream in @nanobpm/workflow (nano-ide).",
  },
  {
    model: "converge-cell",
    blockedReason:
      "blocked (shared S4 cell): a hand-authored ADR 0006 S4 fine-grained cell " +
      "(converge handoff) composed into feature by callActivity; not yet ported to " +
      "a @nanobpm/workflow `defineFlow`.",
  },
  {
    model: "merge-cell",
    blockedReason: `${MULTI_START_END_BLOCK} (merge-cell: 1 start, 2 ends)`,
  },
  {
    model: "wait-gate",
    blockedReason: `${MULTI_START_END_BLOCK} (wait-gate: 1 start, 2 ends)`,
  },
  {
    model: "human-escalation",
    blockedReason: `${MULTI_START_END_BLOCK} (human-escalation: 1 start, 3 ends)`,
  },
  {
    model: "escalation-steward",
    blockedReason:
      "blocked (agent-task marker + gateway merge): single top-level start/end, but its " +
      "`senior:escalation-steward` task carries the <zeebe:agentDefinition agentType=\"external\" /> " +
      "marker issue #745 requires on every prompt-bearing senior:* task (a marker the published " +
      "@nanobpm/workflow compiler cannot emit — the class-3 block), AND its `any eligible?` " +
      "exclusive gateway is a two-way split whose `eligible`/`none` out-edges re-converge on the " +
      "shared `done` end event (an explicit-join topology the structured-only builder cannot emit " +
      "without inserting its own gateway). Awaits an agent-marker option on task() and an " +
      "arbitrary-graph / explicit-join builder upstream in @nanobpm/workflow (nano-ide).",
  },
  {
    model: "prerequisite-wait",
    blockedReason:
      `${MULTI_START_END_BLOCK} (prerequisite-wait: 2 starts, 3 ends counting its embedded poll ` +
      "subProcess; also an interrupting timer boundary event on that subProcess, which defineFlow cannot express)",
  },
  {
    model: "issue-labelling",
    blockedReason:
      "blocked (timer start + agent-task marker + gateway merge, issue #896): its start event is a " +
      "repeating TIMER start (`R/P1D`), which the published @nanobpm/workflow builder has no start-event " +
      "variant for; its `senior:issue-labelling` task carries the <zeebe:agentDefinition " +
      "agentType=\"external\" /> marker the compiler cannot emit (the class-3 block); and its two " +
      "exclusive gateways plus the agent SLA boundary all re-converge on the shared `done` end event " +
      "(the explicit-join topology the structured-only builder cannot emit). Awaits a timer-start " +
      "option, an agent-marker option on task() and an explicit-join builder upstream in " +
      "@nanobpm/workflow (nano-ide).",
  },
  {
    model: "followup-review",
    blockedReason:
      "blocked (not yet ported): a linear single-start/single-end golden (start → " +
      "`followup-review-task` user task → `apply` service task → done) added by the " +
      "follow-up harvest feature; not yet ported to a @nanobpm/workflow `defineFlow` with " +
      "whole-model parity (its user-task form binding and ioMappings need a faithful port).",
  },
  {
    model: "issue-delivery-settle",
    blockedReason:
      "blocked (boundary events + agent-task marker): single top-level start/end, but the golden " +
      "attaches boundary events to its activities (not expressible with the published " +
      "@nanobpm/workflow builder, whose FlowNode union has no boundary event) and carries the " +
      "<zeebe:agentDefinition agentType=\"external\" /> marker on its senior:scope-classify " +
      "agent task, which the published compiler cannot emit (see AGENT_MARKER_BLOCK).",
  },
  {
    model: "release-gate",
    blockedReason: `${MULTI_START_END_BLOCK} (release-gate: 1 start, 2 ends)`,
  },
  {
    model: "issue-claim-gate",
    blockedReason: `${MULTI_START_END_BLOCK} (issue-claim-gate: 1 start, 2 ends; also a timer-raced wait subprocess)`,
  },
  {
    model: "pr-slot-gate",
    blockedReason: "blocked (event-based gateway, not yet expressible in `defineFlow`): the slot wait races the `pr-slot-granted` message against a re-check timer (issue #2052)",
  },
  {
    model: "lock-drain-gate",
    blockedReason:
      "blocked (shared delivery cell, not yet ported): a hand-authored single-start/single-end " +
      "cell holding the human lock-drain-escalation user task (issue #1362), called by compiled " +
      "delivery-graph agent steps through callActivity; not yet ported to a @nanobpm/workflow " +
      "`defineFlow` with whole-model parity (its user-task assignment and ioMappings need a faithful port).",
  },
  {
    model: "wait-probe",
    blockedReason:
      `${MULTI_START_END_BLOCK} (wait-probe: 2 starts, 2 ends counting its embedded poll-loop ` +
      "subProcess; also an interrupting timer boundary event on that subProcess, which defineFlow cannot express)",
  },
  {
    model: "delivery-connector",
    blockedReason:
      "blocked (shared delivery cell, not yet ported): a hand-authored single-start/single-end " +
      "cell that runs a delivery-graph connector node (two service tasks and an exclusive gateway) " +
      "called by the compiled delivery graph through callActivity; not yet ported to a " +
      "@nanobpm/workflow `defineFlow` with whole-model parity (its ioMappings and task headers " +
      "need a faithful port).",
  },
  {
    model: "integration-fix",
    blockedReason:
      "blocked (agent-task marker + SLA scope): single top-level start/end, but its " +
      "`senior:integration-fix` task carries the <zeebe:agentDefinition agentType=\"external\" /> " +
      "marker and runs in an activation-anchored SLA subProcess bounded by an interrupting " +
      "conditional boundary event (issue #1161), none of which defineFlow can express.",
  },
];
