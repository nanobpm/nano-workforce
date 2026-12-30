// nano-workforce — the TRUSTED, DETERMINISTIC compiler for an agent-authored delivery graph
// (ADR 0005, slice S1). It is the fast, safe INNER LOOP a co-designing agent hammers: given an
// agent-authored `DeliveryGraph` (the JSON contract from slice S0), it VALIDATES (the pure
// `validateDeliveryGraph` semantic check), then COMPILES it to a native artifact, and RENDERS a
// preview — but it NEVER deploys or dispatches anything (Decision 5/6: `compile` and `start` are
// SEPARATE doors; there is deliberately no `dryRun` flag on the start door). Being side-effect-free,
// it is callable repeatedly while the agent iterates JSON → compile → fix.
//
// Two invariants make it TRUSTED (Decision 1/2 — the closed node vocabulary is the trust boundary):
//
//   • It is human-written and DETERMINISTIC: the same input JSON always produces byte-identical
//     output (BPMN, diagram, resolved graph). Nodes/edges are sorted by id and every generated id is
//     assigned positionally, so there is no map-iteration or timestamp nondeterminism.
//   • It only ever instantiates ALLOWLISTED node kinds. The `compileNode` switch is exhaustive over
//     the closed `DeliveryNodeKind` union with a `never` default, so the compiler CANNOT emit a
//     construct for a non-allowlisted kind — a new kind fails `tsc` until it is deliberately handled.
//     `validateDeliveryGraph` is the runtime guard (an unknown kind is rejected before compilation);
//     the exhaustive switch is the compile-time guarantee.
//
// Compile-to-native (the first cut, Decision 6): each node maps to an engine-native call
// activity / sub-process (a `wait` reuses the real `readiness-gate`; `agent`/`connector` target
// forward-declared bodies S4 binds) and each edge becomes a native sequence flow, with explicit
// parallel gateways for genuine fan-out (>1 downstream) and fan-in (>1 upstream). This slice targets
// the WIRING/SHAPE — the concrete node bodies land in S4.

import type {
  CompileDeliveryGraphErrors,
  CompileDeliveryGraphResult,
  DeliveryFact,
  DeliveryGraph,
  DeliveryHumanStop,
  DeliveryNode,
  DeliverySideEffect,
  ResolvedDeliveryEdge,
  ResolvedDeliveryNode,
} from "../nano-generated/api-io.d.ts";
import { TRANSCRIPT_URL_BASE_VAR, TRANSCRIPT_URL_VAR } from "./agentic/transcript-url.ts";
import { CONVERGE_MERGE_TARGET, CONVERGE_TARGET, isConvergeTarget, MERGE_MAIN_TARGET } from "./convergeTargets.ts";
import { DELIVERY_CONNECTOR_TASK_TYPE } from "./deliveryConnector.ts";
import {
  AGENT_RESULT_LOCAL_VARS,
  AGENT_RESUME_CHECKPOINT_VAR,
  analyzeExclusiveTopology,
  CONNECTOR_CELL_INPUT_VARS,
  CONNECTOR_RESULT_LOCAL_VARS,
  canonicalJson,
  type DeliveryGraphError,
  deliveryNodeFacts,
  ESCALATION_DECISION_RETRY,
  ESCALATION_DECISION_VAR,
  ESCALATION_LOCAL_VARS,
  ESCALATION_NOTE_VAR,
  exclusiveSplitNodes,
  HUMAN_RESULT_LOCAL_VARS,
  hasXmlInvalidChars,
  isWaitReservedFactName,
  redactConnectorValue,
  resolveDeliveryFrom,
  stripXmlInvalidChars,
  validateDeliveryGraph,
} from "./deliveryGraph.ts";
import { DELIVERY_CONTRACT_TWIN_SUFFIX, DELIVERY_ESCALATION_TWIN_SUFFIX, DELIVERY_HUMAN_ELEMENT, DELIVERY_HUMAN_PROCESS_ID, DELIVERY_QUEUE_ESCALATION_TWIN_SUFFIX, DELIVERY_WAIT_ESCALATION_TWIN_SUFFIX, ESCALATION_FORM, GENERIC_HUMAN_FORM, resolveHumanForm } from "./deliveryHuman.ts";
import { type DeliveryLayoutInfo, type DeliveryLayoutResult, type LayoutWithFallbackOptions, layoutWithFallback } from "./deliveryLayout.ts";
import { ESCALATION_ASSIGNEE_FEEL, ESCALATION_CANDIDATE_GROUPS_FEEL } from "./escalationAssignee.ts";
import { opensNewPr } from "./nodePolicy.ts";
import { JOB_PRIORITY_EXPRESSION } from "./priority.ts";
import { DEFAULT_BACKOFF, DEFAULT_EVERY_MS, DEFAULT_ON_TIMEOUT, DEFAULT_TIMEOUT_MS, isProbeKind, normalizePoll, redactString } from "./readiness.ts";
// `redactFreeText` now lives in the low-level `redactText.ts` helper (both this compiler and
// `deliveryHuman.ts` import it there) to break the former `compiler ⇄ deliveryHuman` import cycle
// (PR #863 review). Re-exported here so existing `./deliveryGraphCompiler.ts` consumers keep resolving it.
import { redactFreeText } from "./redactText.ts";
import { AGENT_TASK_NS } from "./repoEnvelope.ts";
import { LOCK_DRAIN_TIMEOUT } from "./repoLock.ts";
import { LOCK_GRANTED_MESSAGE } from "./repoLockStore.ts";
import { isoDuration } from "./reviewWait.ts";
import { PUSH_EVIDENCE_ATTEMPT_VAR } from "./supervisorPushBridge.ts";

export { redactFreeText };

/** A display-safe rendering of a `wait` probe's target for user-visible BPMN name/documentation
 * (issue #778 review): a `command` target is an arbitrary shell snippet that can embed a secret, so it
 * is never surfaced — only a fixed placeholder; an `http` target can carry a credential in its
 * `user:pass@` userinfo or `?query`/`#fragment`, so it goes through the same {@link redactString} log
 * redaction. A structured, non-credential identifier (`owner/repo#42`, `pkg@version`, `owner/repo@ref`,
 * a `<node>.<fact>` ref) is shown VERBATIM — but because the graph validator only requires a non-empty
 * target (and `parsePrTarget` accepts any prefix before `#<digits>`), a URL-SHAPED value smuggled into
 * one of those kinds is still routed through the same URL-only {@link redactConnectorValue}, so a
 * `//user:pass@host/repo#42` has its credential stripped while a legitimate `#`/`@` in a structured ref
 * (which is not URL-shaped) is left untouched. The RAW target is retained only in runtime variables (the
 * probe config + the escalation diagnostics), never in the deployed documentation the explorer/modeler
 * shows. */
export function redactProbeTargetForDisplay(probe: { readonly kind: string; readonly target: string }): string {
  // NORMALIZE the kind first — `parseProbe` (`readiness.ts`) trims `wait.kind` before the worker keys
  // on it, and the semantic validator only requires a non-empty string, so an internal/direct graph
  // with `kind: " command "` runs as a COMMAND probe at runtime. Comparing the RAW (padded) kind here
  // would miss that, route its arbitrary shell target through the URL-only `redactConnectorValue`, and
  // leak it into the deployed BPMN documentation instead of `<redacted>` (issue #778 review — thread
  // deliveryGraphCompiler.ts:70). Classify on the TRIMMED-RAW kind — the SAME `str(raw.kind).trim()`
  // the runtime `parseProbe` keys on — and do NOT `stripXmlInvalidChars` it first: an XML-invalid char
  // is not whitespace `parseProbe` trims, so a control-char-smuggled kind (`kind: "command\x01"`,
  // `kind: "pr\x01"`) is REJECTED at runtime and never runs. Stripping the char before classifying
  // would sanitise `"pr\x01"` toward a genuine `pr`, take the verbatim structured-target path, and leak
  // an arbitrary secret-bearing target into the staged BPMN documentation for a probe that can never run
  // (issue #778 review — thread deliveryGraphCompiler.ts:81, over :78). Any kind that is not an exact
  // recognised `isProbeKind` after trimming falls to the unconditional `<redacted>` below.
  const kind = probe.kind.trim();
  if (kind === "command") return "<redacted>";
  // TRIM the target first — `parseProbe` (`readiness.ts`) trims `target` for EVERY kind before the worker
  // keys on it, so a padded ` owner/repo#1 ` and `owner/repo#1` are the SAME runtime probe. Rendering the
  // raw (padded) value would leave the whitespace in `nodeDisplay`/`semanticBpmn`, forking the graph digest
  // (and run key) from the trimmed-equivalent graph even though both probe the same value (issue #778
  // review — thread deliveryGraphCompiler.ts:75).
  const target = probe.target.trim();
  // `stripXmlInvalidChars` BEFORE `redactString`: an XML-forbidden control (e.g. `\x0B`) hidden inside
  // the `user:pass@` userinfo would otherwise split `redactString`'s `//…@` match, escape redaction, and
  // be re-joined into a live credential once the renderer strips that control (issue #778 review).
  if (kind === "http") return redactString(stripXmlInvalidChars(target));
  // A kind that is not a recognised {@link isProbeKind} is MALFORMED — `parseProbe` rejects it at
  // dispatch so it never runs, but the compiler still renders its target into the STAGED BPMN
  // documentation/preview at compile time. That target could be an arbitrary command-like/secret-bearing
  // snippet smuggled under a not-quite-known kind (`kind:"command\x01"`, `kind:"pr\x01"`, `kind:"cmd"`),
  // so routing it through the URL-only `redactConnectorValue` would leak it verbatim. Redact it
  // unconditionally, exactly like a `command` target — only a genuinely structured kind (`pr`/`epic`/
  // `npm`/`github-check`/`capability`) shows its target (issue #778 review — thread
  // deliveryGraphCompiler.ts:81, over :78).
  if (!isProbeKind(kind)) return "<redacted>";
  return redactConnectorValue(target);
}

/** The task-header key that carries an `agent` node's DECLARED per-node repository spec (#739) into the
 * compiled BPMN. It is a DIGEST-STABLE, env-free marker — pure graph content — so two graphs differing
 * only in a node's declared `repository`/`baseBranch` content-address differently (they are different
 * graphs), while the env-dependent parts of the real envelope (`cloneTimeoutMs`) and the run-level
 * FALLBACK repo are NOT baked here (they are injected by the runner POST-digest, so the same graph in
 * two environments / two runs still shares one id). The runner replaces this single marker header on
 * every agent service task with the flattened EFFECTIVE `io.nanobpm.agentTask.*` envelope headers
 * (declared ?? run-level), or strips it for an unresolved/`repoless` cell. The `__` prefix marks it as
 * an internal marker the harness never reads. */
export const AGENT_REPO_SPEC_HEADER = `${AGENT_TASK_NS}.__repoSpec`;

/** The converge-enrollment target an `agent` node's completion-policy flags lower to (issue #962):
 * `merge` (which the validator requires to imply `converge` — `merge-requires-converge`) lowers to the
 * unit-level land (`converge-merge` — converge AND drive the merge loop); `converge` alone lowers to
 * the review-only `converge` (stop at `converged`). Returns `null` when the node carries no policy.
 * Derived from the ONE canonical vocabulary (`convergeTargets.ts`) so the lowered enrollment and every
 * authored `connector[converge*]` node dispatch through the same targets. Exported so the runner's
 * `nodeInputs` seed derives the SAME target (never a second copy of the mapping). */
/**
 * The ONE canonical required-emit derivation (issues #731/#761/#962), keyed by node id and shared by the
 * compiler's producer-contract gate and the runner's prompt rendering so they can never drift. A fact is
 * required when some edge threads it fact-qualified (`from: "<node>.<fact>"`); additionally the lowered
 * converge/merge enrollment is itself a required consumer of the node's `pr`, independently of any edge.
 * Routing-only facts (named only in a `when` guard) stay optional.
 */
export function requiredEmitsByNodeId(
  nodes: readonly { id: string; kind: string; agent?: { converge?: boolean; merge?: boolean } }[],
  edges: readonly { fromNode: string; fromFact?: string | undefined }[],
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (id: string, fact: string): void => {
    const set = out.get(id) ?? new Set<string>();
    set.add(fact);
    out.set(id, set);
  };
  for (const edge of edges) if (edge.fromFact !== undefined) add(edge.fromNode, edge.fromFact);
  for (const node of nodes) if (node.kind === "agent" && node.agent !== undefined && agentEnrollmentTarget(node.agent) !== null) add(node.id, "pr");
  return out;
}

/**
 * Issue #1028 (PR #1302 review): the required emits of `producer` that a `skipped` agent may leave null.
 * A fact is exempt only when EVERY consumer that binds it (transitively through waits) can complete as a skip no-op: a
 * `connector` with a converge target (`skippedConvergeSources`) or a `wait` (late-bound probe target,
 * `skippedTargetDetail`); a policy-flagged agent's lowered enrollment is itself a skip-aware converge
 * connector. Any other consumer (a non-converge connector, a human, an agent) ignores the skip marker,
 * so it keeps the non-null producer gate. Fails closed: an unknown consumer kind is never skip-aware.
 */
export function skipExemptEmits(
  producer: { id: string; kind: string; agent?: { converge?: boolean; merge?: boolean } },
  nodes: readonly DeliveryNode[],
  edges: readonly { fromNode: string; fromFact?: string | undefined; to: string; when?: string | undefined; default?: boolean | undefined }[],
): Set<string> {
  const exempt = new Set<string>();
  if (producer.kind !== "agent") return exempt;
  const blocked = new Set<string>();
  // Memoised per call (PR #1302 review r4949120463): a shared downstream node is evaluated once, so a
  // reconverging graph stays linear. The producer is pre-marked `false` so a path back to it fails closed.
  const memo = new Map<string, boolean>([[producer.id, false]]);
  // The lowered converge/merge enrollment has no edge but is a skip-aware converge consumer of `pr`.
  if (producer.agent !== undefined && agentEnrollmentTarget(producer.agent) !== null) exempt.add("pr");
  for (const e of edges) {
    if (e.fromNode !== producer.id || e.fromFact === undefined) continue;
    if (skipAwareEdge(e, nodes, edges, memo)) exempt.add(e.fromFact);
    else blocked.add(e.fromFact);
  }
  for (const f of blocked) exempt.delete(f);
  return exempt;
}

/** The routing facts `nodeId`'s outgoing guards split on — empty when any outgoing edge is a `default`
 * (a null routing fact then simply takes the else branch). ONE derivation shared by the compiled gate
 * (`NodeWiring.guardFacts`) and {@link skipNullableEmits}. */
export function producerGuardFacts(
  nodeId: string,
  edges: readonly { fromNode: string; when?: string | undefined; default?: boolean | undefined }[],
  nodeFacts: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  if (edges.some((e) => e.fromNode === nodeId && e.default === true)) return new Set();
  return new Set(
    edges
      .filter((e) => e.fromNode === nodeId && e.when !== undefined)
      .map((e) => resolveDeliveryFrom(e.when ?? "", nodeFacts).fact)
      .filter((f): f is string => f !== undefined),
  );
}

/** Issue #1028 (PR #1302 review): the required emits a `skipped` agent may leave null — the canonical
 * source for BOTH the compiled producer gate and the agent-facing producer contract (prompt), so the two
 * can never disagree. {@link skipExemptEmits} minus the node's own routing facts (a null guard fact
 * strands the run at the split, so the gate requires it even on a skip). Every NON-skipped outcome
 * still needs every required emit non-null. */
export function skipNullableEmits(
  producer: { id: string; kind: string; agent?: { converge?: boolean; merge?: boolean } },
  nodes: readonly DeliveryNode[],
  edges: readonly { fromNode: string; fromFact?: string | undefined; to: string; when?: string | undefined; default?: boolean | undefined }[],
  nodeFacts: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const exempt = skipExemptEmits(producer, nodes, edges);
  for (const f of producerGuardFacts(producer.id, edges, nodeFacts)) exempt.delete(f);
  return exempt;
}

type SkipEdge = { fromNode: string; fromFact?: string | undefined; to: string; when?: string | undefined; default?: boolean | undefined };

/** Whether the fact-qualified edge `e` hands a skipped producer's null fact to a consumer that turns it
 * into a skip no-op. Binding-specific (PR #1302 review r4951061834): the consumer must take its
 * skip-aware TARGET from exactly this fact — a `wait` whose `wait.target` is `<from>.<fact>`, or a
 * converge connector whose `payload.pr` names it (or, omitted, auto-binds it as the sole source,
 * mirroring `skippedConvergeSources`). A consumer polling a literal or binding a different input runs
 * despite the null fact, so the edge keeps the non-null gate. Then the consumer's own downstream must
 * be skip-aware too ({@link skipAwareConsumer}). */
function skipAwareEdge(e: SkipEdge, nodes: readonly DeliveryNode[], edges: readonly SkipEdge[], memo: Map<string, boolean>): boolean {
  if (e.fromFact === undefined) return false;
  const ref = `${e.fromNode}.${e.fromFact}`;
  const consumer = nodes.find((n) => n.id === e.to);
  let binds = false;
  if (consumer?.kind === "wait") {
    const target: unknown = consumer.wait.target;
    binds = typeof target === "string" && target.trim() === ref;
  } else if (consumer?.kind === "connector" && isConvergeTarget(consumer.connector.target.trim())) {
    const payload: unknown = consumer.connector.payload;
    const pr: unknown = typeof payload === "object" && payload !== null ? Reflect.get(payload, "pr") : undefined;
    if (typeof pr === "string" && pr.trim() !== "") binds = pr.trim() === ref;
    else {
      const incoming = edges.filter((x) => x.to === consumer.id && x.fromFact !== undefined);
      const named = incoming.filter((x) => x.fromFact === "pr");
      const sources = named.length > 0 ? named : incoming;
      binds = sources.length === 1 && sources[0] === e;
    }
  }
  return binds && skipAwareConsumer(e.to, nodes, edges, memo);
}

/** Whether node `id` (already known to bind a skipped fact as its target) completes as a skip no-op
 * WITHOUT handing a null required fact to a skip-blind node. A skipped wait/converge connector
 * publishes null for each of its own emits — so it is aware only if EVERY fact-qualified edge out of it
 * is (transitively, binding-specifically) skip-aware too (PR #1302 reviews r4948720822, r4949120311).
 * Memoised per node; a node still being evaluated is pre-marked `false`, so a cycle fails closed. */
function skipAwareConsumer(id: string, nodes: readonly DeliveryNode[], edges: readonly SkipEdge[], memo: Map<string, boolean>): boolean {
  const cached = memo.get(id);
  if (cached !== undefined) return cached;
  memo.set(id, false);
  // A skipped wait/connector publishes null for its emits, so a guarded split on them with no default
  // would strand at the gateway (PR #1302 review r4949884875): such a node is not skip-aware.
  let aware = !hasGuardsWithoutDefault(id, edges);
  if (aware) aware = edges.every((e) => e.fromNode !== id || e.fromFact === undefined || skipAwareEdge(e, nodes, edges, memo));
  memo.set(id, aware);
  return aware;
}

function hasGuardsWithoutDefault(
  id: string,
  edges: readonly { fromNode: string; when?: string | undefined; default?: boolean | undefined }[],
): boolean {
  const out = edges.filter((e) => e.fromNode === id);
  return !out.some((e) => e.default === true) && out.some((e) => e.when !== undefined);
}

export function agentEnrollmentTarget(agent: { converge?: boolean; merge?: boolean }): string | null {
  if (agent.merge === true) return CONVERGE_MERGE_TARGET;
  if (agent.converge === true) return CONVERGE_TARGET;
  return null;
}

/** The engine-native BODY every node kind delegates to (Decision 2 — the graph SCHEDULES, it does not
 * re-implement execution). Each node compiles to an EMBEDDED `bpmn:subProcess` that shares the parent
 * variable scope. This is a deliberate per-node choice, NOT an engine constraint: `callActivity`
 * executes on both the testkit WASM engine and the deployed broker (`feature.bpmn` calls
 * `implement-cell`/`converge-cell`). The node bodies stay inline because the shared cells (#591) do not
 * yet carry the per-node semantics a delivery graph compiles in — multi-emit fail-closed re-arm (#878),
 * `onTimeout: continue` (#462), value-resumable escalation gates (#876), node-local scope isolation and
 * live per-node progress attribution (#1055), and run-unique ledger-deduped PR enrollment (#962). The
 * cell generalisation that lets the compiler call them is tracked from #593 (#1812–#1815). The inner task delegates to
 * a real, already-registered worker / user-task body:
 *   • `agent`     → the `senior:*` job the node names (the implementation-task body).
 *   • `wait`      → the `pr.readiness-probe` service task (the reusable ReadinessProbe poll gate; the
 *                   `pr` kind is S2). Polling its own target is what makes an unrelated upstream event
 *                   unable to falsely resolve the wait (#274/S2 concurrency-correctness).
 *   • `human`     → the S3 scheduled user-task + generic form + SLA (`delivery-human-task__<el>`,
 *                   recognised by the `isDeliveryHumanElement` convention so it routes through the ONE
 *                   canonical completer and the Tasks inbox).
 *   • `connector` → the `pr.delivery-connector` dedupe stub, run in the shared `delivery-connector` cell
 *                   (issue #1815) together with its hold-to-end hand-off release (a real, idempotent node).
 * Kept as the single source of truth so the compiler, the resolved-preview and the runner agree on
 * the delegation target each node names. */
const DELEGATE_TASK_TYPE: Record<Exclude<DeliveryNode["kind"], "agent" | "human">, string> = {
  wait: "pr.readiness-probe",
  connector: DELIVERY_CONNECTOR_TASK_TYPE,
};

/** True when a compiled `<el>_task` job type is a HOST delegate (a `wait`/`connector` node) rather
 * than an `agent` node — derived from {@link DELEGATE_TASK_TYPE}, so any agent job type (with or
 * without a colon) is classified as an agent (issue #1262). */
export function isDeliveryHostDelegateJobType(jobType: string): boolean {
  return Object.values(DELEGATE_TASK_TYPE).includes(jobType);
}

/** The BPMN `bpmn:process` id of the compiled one-shot definition (S1). Stable across compiles of the
 * same graph — the pure S1 preview always emits this base id. The S4 runner (`deliveryRunner.ts`)
 * derives a CONTENT-ADDRESSED deploy id from it (`delivery-graph-<sha>`), so re-deploying the same
 * graph is idempotent and stale definitions are GC-identifiable; exported here as the single source of
 * truth so the runner never hardcodes the literal it substitutes. */
export const DELIVERY_GRAPH_PROCESS_ID = "delivery-graph";

/** The run-level node SLA fallback (`PT1H`) — the SINGLE SOURCE OF TRUTH shared by the compiler's
 * bounded-timeout ioMapping and the runner's `DEFAULTS.nodeTimeout` (PR #876 review). A node released
 * with no per-node and no run-level timeout falls back to THIS one constant, so the two code paths can
 * never drift to two different "default SLA" values (derivation-over-duplication). */
export const DELIVERY_NODE_DEFAULT_TIMEOUT = "PT1H";

/** Issue #1016 review: the agent work-SLA check CADENCE is bounded independently of the SLA itself.
 * Checking only every `nodeTimeout` lets a job activated just after a tick run for almost TWO budgets
 * before it is caught; re-checking at most every {@link AGENT_SLA_CHECK_MAX_INTERVAL} bounds the
 * detection delay to that interval (a shorter SLA is checked at its own length). */
export const AGENT_SLA_CHECK_MAX_INTERVAL = "PT5M";

/** Issue #1020: the fallback queue-wait threshold for a never-activated agent-node job (twice the
 * default node SLA). The runner normally seeds `agentQueueWait(timeout)` per node. */
export const AGENT_QUEUE_WAIT_DEFAULT = "PT2H";

/** A `human` node's canonical per-node task id (`delivery-human-task__<element>`). Since issue #1916 the
 * node's task runs in the shared `delivery-human` cell under the bare id, and `resolveDeliveryHumanTask`
 * maps it back onto THIS id — so `human_labels`, the run phase and the completion-flag name stay keyed on
 * one per-node id, and a graph compiled before #1916 (whose task was inlined under it) keeps resolving. */
function humanTaskElement(element: string): string {
  return `${DELIVERY_HUMAN_ELEMENT}__${element}`;
}

/** The BPMN element id a service node's bounded-timeout escalation user task carries — same
 * human-completable convention as a human node, so a stalled `agent`/`wait`/`connector` escalates onto
 * the Tasks inbox and is answerable by a human OR an agent (ADR 0046). */
function escalationTaskElement(element: string, kind?: DeliveryNode["kind"]): string {
  // A `wait` gate's escalation has no retry semantics, so it renders the select-less generic form and
  // stamps the `__wait` kind marker into its id — letting `escalationFormId` DERIVE that form from the
  // id rather than inferring the retry-capable form from the shared `__esc` suffix (PR #863 review).
  const suffix = kind === "wait" ? DELIVERY_WAIT_ESCALATION_TWIN_SUFFIX : DELIVERY_ESCALATION_TWIN_SUFFIX;
  return `${DELIVERY_HUMAN_ELEMENT}__${element}${suffix}`;
}

/** Issue #1020: an agent node's queue-wait capacity alert twin (`delivery-human-task__<el>__esc__queue`). */
function queueEscalationTaskElement(element: string): string {
  return `${DELIVERY_HUMAN_ELEMENT}__${element}${DELIVERY_QUEUE_ESCALATION_TWIN_SUFFIX}`;
}

/** The BPMN element id an `agent` node's PRODUCER-CONTRACT escalation user task carries (issue #731) —
 * distinct from the `__esc` timeout twin so a node can carry both a bounded-timeout escalation AND a
 * post-completion contract-gate escalation without an id collision. Same human-completable convention
 * (`delivery-human-task__…` → recognised by `isDeliveryHumanElement`, routed onto the Tasks inbox), so
 * a producer that finishes without doing its job escalates AT that node and is answerable by a human
 * OR an agent. */
function contractEscalationTaskElement(element: string): string {
  return `${DELIVERY_HUMAN_ELEMENT}__${element}${DELIVERY_CONTRACT_TWIN_SUFFIX}`;
}

// ESCALATION_DECISION_VAR / ESCALATION_DECISION_RETRY / ESCALATION_LOCAL_VARS / AGENT_RESULT_LOCAL_VARS /
// CONNECTOR_RESULT_LOCAL_VARS are imported from ./deliveryGraph.ts (their canonical home — the
// validator's reservedDeliveryFactNames derives from them there without an import cycle).
// ESCALATION_LOCAL_VARS is [ESCALATION_DECISION_VAR,"value",ESCALATION_NOTE_VAR]; AGENT_RESULT_LOCAL_VARS is the
// canonical node-local agent result contract (every resources/prompts/*.md output field);
// CONNECTOR_RESULT_LOCAL_VARS the connector's fixed result metadata. All three are declared node-local
// on the subProcess and cleared on retry so a node's report never leaks to the shared root.

/** The node-local boolean the preflight input mapping binds (see {@link nodeInputsPreflightFeel}). */
const NODE_INPUTS_PREFLIGHT_VAR = "nodeInputsPresent";

/** FEEL for the per-node preflight guard: `true` when the runner-seeded `nodeInputs.<el>` config is
 * present, else a FEEL `assert` failure — an input-mapping incident on the node whose message names the
 * cause and the fix, instead of a node that runs with null config and escalates with no explanation. */
export function nodeInputsPreflightFeel(el: string): string {
  return `=${nodeInputsAssertExpr(el)}`;
}

/** The bare FEEL `assert(…)` behind {@link nodeInputsPreflightFeel}, for embedding in a larger expression
 * (a gateway condition has no input mapping to carry the preflight). */
function nodeInputsAssertExpr(el: string): string {
  const present = `is defined(nodeInputs) and nodeInputs != null and is defined(nodeInputs.${el}) and nodeInputs.${el} != null`;
  const cause =
    `delivery-graph node ${el}: its runner-seeded config nodeInputs.${el} is missing from the process ` +
    "instance (lost root variables?). Restore the instance's root variables (nodeInputs), then resolve " +
    "this incident: the parked element re-evaluates its inputs from the restored config and continues.";
  return `assert(true, ${present}, ${feelStr(cause)})`;
}

/** A distinctive infix stamped into the compiler-generated resume-validity flag variable ({@link
 * resumeValidVar}) to visually mark it as an internal engine variable rather than a user fact. It is
 * NOT a reserved fact-name namespace — reserving it in the public `DeliveryFact.name` space would
 * silently reject previously valid names (e.g. `my__flag__fact`) that openapi still advertises as legal
 * and that durable library/proposal rows may already carry (PR #876 review). Collision-freedom is
 * instead guaranteed structurally at the single bind site (see {@link escalationTaskLines}), so this
 * infix is only a readability aid. */
const FLAG_VAR_INFIX = "__flag__";

/** The internal FEEL variable the resume-validation gateway routes on (PR #876 review). Derived from
 * the escalation task's compiler-generated element id (sanitised to a FEEL-safe identifier) — NOT from
 * the user fact-name space — so it can never collide with a user-declared emit fact bound into the same
 * escalation subprocess scope (an `agent`/`connector` emit binds under its own `fact.name`). This
 * removes the need to RESERVE a user-visible fact name (`resumeValid`) and the recompilation break that
 * reserving it would impose on durable rows that already carry a fact of that name.
 *
 * The sanitised element id is still a legal FACT-NAME string (`^[A-Za-z_][A-Za-z0-9_]*$`), so a node
 * could in principle declare an emit NAMED EXACTLY this flag — and for a single-emit `agent`/`connector`
 * node that fact's emit-source var IS its own name ({@link factSourceVar}), which would map the
 * recovered fact value AND this boolean flag onto the ONE variable. Rather than RESERVE part of the
 * public fact-name space to forbid that (which would break previously valid names — PR #876 review),
 * the single bind site in {@link escalationTaskLines} makes the generated flag name collision-free
 * against this node's actual emit-source target by construction (a deterministic unused suffix). */
export function resumeValidVar(esc: string): string {
  return `${esc.replace(/[^A-Za-z0-9_]/g, "_")}${FLAG_VAR_INFIX}resumeValid`;
}

/** The self-reported completion statuses an `agent` node's job may return that count as a TERMINAL
 * SUCCESS and are allowed to route their result onward (issue #731). Everything else — the pathological
 * `in_progress` an agent that delegated/returned-before-finishing reports (instance 10746), a `blocked`/
 * `failed`/`escalated` give-up, or any unrecognised free-formed status — fails the producer status gate
 * and escalates AT the node instead of threading an incomplete result into a downstream consumer. An
 * ABSENT/null status passes the gate (a status-less completion — an older fleet worker or a bare test
 * stub — is not itself the failure mode; the required-emit gate still catches a missing data fact).
 *
 * The list deliberately includes the unambiguous AFFIRMATIVE-COMPLETION aliases agents actually report
 * — `completed`/`success`/`succeeded` (issue #932: agents kept reporting `status: "completed"` after
 * FULLY delivering — every required emit present — and the narrow list parked that good work on a
 * human "Continue" escalation as a contract violation; nano-bpm#1337 → PR #1464 escalation 584376,
 * nano-bpm#1463 → PR #1476 escalation 599960). An affirmative alias is normalised to terminal-success
 * AT THE GATE: it routes onward exactly like `done` — the required-emit clauses still gate it, so a
 * `completed` WITHOUT its required emits still escalates. Only UNAMBIGUOUS success claims belong here:
 * a failure / input-required / in-progress report (`failed`, `needs_input`, `in_progress`, …) is NOT a
 * completion claim and must NEVER be added — the gate stays fail-closed for those.
 *
 * Sorted for the compiler's byte-identical-output determinism. Exported as the SINGLE SOURCE OF TRUTH:
 * the compiler's contract gate reads it here, and the runner's `renderProducerContract` (#760) derives
 * the agent-facing status vocabulary from the SAME list — changing it changes both the gate and the
 * prompt at once, so the two representations of the producer contract can never drift. */
export const AGENT_TERMINAL_SUCCESS_STATUSES: readonly string[] = ["completed", "done", "opened", "skipped", "succeeded", "success"];

/** A never-reached exhaustiveness guard: `compileNode`'s `switch` covers every allowlisted kind, so
 * the closed union narrows to `never` here. If a future kind is added to the vocabulary without a
 * compiler arm, `tsc` flags this call — the compile-time half of the trust bound. */
export function assertNever(value: never, context: string): never {
  throw new Error(`${context}: unreachable — non-allowlisted delivery node kind ${JSON.stringify(value)}`);
}

/** XML 1.0's `Char` production forbids, anywhere in a document: the C0 control characters (except tab
 * `#x9`, LF `#xA`, CR `#xD`), the noncharacters U+FFFE/U+FFFF, and unpaired UTF-16 surrogates — none can
 * be represented by an entity, so any of them in an element `name`/`documentation` makes
 * `layoutBpmn`/deployment reject the whole semantic BPMN. The character-class filter is
 * {@link stripXmlInvalidChars}, canonical in `./deliveryGraph.ts` so the validator (which REJECTS such a
 * character in executable FEEL) and this compiler (which strips it from DISPLAY text) share one
 * definition. User-authored display strings (a node's free-form `prompt`, a probe `target`, an emit
 * name) only impose length limits at the OpenAPI edge, so such a character can reach the renderer — and
 * a code-unit truncation elsewhere can even manufacture a lone surrogate from a valid astral character.
 * Strip all of these before emitting any XML text / attribute content (VALID astral pairs are
 * preserved) — dropping an unrepresentable character is the only well-formed rendering. */

/** Escape a string for use as XML text / attribute content, first stripping XML-1.0-forbidden control
 * characters (see {@link stripXmlInvalidChars}). Deterministic and total. */
function escapeXml(value: string): string {
  return stripXmlInvalidChars(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Escape a string for XML ELEMENT TEXT content while KEEPING literal double-quotes — the convention
 * every authored `<bpmn:conditionExpression>` FEEL uses (e.g. `=status = "converged"`). Only `&`, `<`,
 * `>` are entity-escaped (required for text-node well-formedness); quotes stay literal so a FEEL string
 * literal survives to the engine. Safe because the compiler grafts DI onto its own semantic XML without
 * re-serializing it, so these text nodes are never round-tripped/normalized. Deterministic and total. */
function escapeXmlText(value: string): string {
  return stripXmlInvalidChars(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Render a `name=value` XML attribute, choosing the delimiter so FEEL string literals survive the
 * WASM engine's deploy path. That path does NOT decode `&#34;`/`&quot;` entities before FEEL parsing,
 * so a FEEL expression containing a string literal MUST use a SINGLE-QUOTE attribute delimiter with
 * literal double-quotes inside (verified empirically — an entity-escaped `"` silently yields no value,
 * not an incident). When the value has no `"`, the ordinary double-quote form (with full entity
 * escaping) is used. Deterministic. */
/** Throws when an ioMapping target is a dotted `io.nanobpm.agentTask.*` path (issue #1951). */
export function assertNotDottedAgentTaskTarget(target: string): void {
  if (target.startsWith("io.nanobpm.agentTask.")) {
    throw new Error(
      `deliveryGraphCompiler: refusing dotted ioMapping target \`${target}\` — it builds a nested object the harness never reads; ` +
        "return a worker result key literally named io.nanobpm.agentTask.<path> instead.",
    );
  }
}

function attr(name: string, value: string): string {
  if (value.includes('"')) {
    const inner = stripXmlInvalidChars(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&apos;");
    return `${name}='${inner}'`;
  }
  return `${name}="${escapeXml(value)}"`;
}

/** Escape a string for use inside a mermaid quoted label. First strips XML-1.0-forbidden control
 * characters (see {@link stripXmlInvalidChars}) — the same free-form node labels feed the Mermaid path,
 * so a stray control char (e.g. `\x01` in a prompt) would otherwise make the preview unparsable. Mermaid
 * then uses `#` HTML-entity escapes: `&`, `<`, `>` and `"` are encoded (`#amp;`/`#lt;`/`#gt;`/`#quot;`)
 * so free-form prompt/target text can't be interpreted as markup and make a label render wrong or vanish
 * (`&` is encoded FIRST so its `#amp;` isn't re-encoded). Any line break — LF **or** a bare/`\r\n` CR
 * (a valid char `stripXmlInvalidChars` preserves) — is folded to a space, since a raw break inside the
 * line-oriented Mermaid source would make the preview unparsable. */
function escapeMermaid(value: string): string {
  return stripXmlInvalidChars(value)
    .replace(/&/g, "#amp;")
    .replace(/</g, "#lt;")
    .replace(/>/g, "#gt;")
    .replace(/"/g, "#quot;")
    .replace(/\r\n?|\n/g, " ");
}

/** A node's typed emits, normalised to a stable array (absent → `[]`). */
function normaliseEmits(node: DeliveryNode): DeliveryFact[] {
  return Array.isArray(node.emits) ? node.emits.map((f) => ({ ...f })) : [];
}

/** Locale-independent, byte-stable string ordering: compares by UTF-16 code unit, so the sort is
 * identical across host locales (unlike `localeCompare`, whose collation varies by runtime locale for
 * non-ASCII ids). This keeps the compiler's "byte-identical across environments" determinism guarantee
 * strict. Returns -1 / 0 / 1. */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The engine variable a producer node's OUTPUT mapping reads to publish a declared emitted `fact`
 * (S4 late-binding). Each node kind's real body exposes the observed value under a canonical name:
 *   • `wait` (readiness-gate) — a `mergedSha` fact reads the merge oid; a `prCount` fact reads the
 *     epic-match `prCount` bind (how many slice PRs a `wait[epic]` landed); a `releasedTag` fact reads the
 *     `wait[pr released]` tag bind (#1493); a `pr` fact reads the
 *     dedicated `closingPr` bind (the closing PR a `wait[issue, closed-by-pr-merged]` gate hands downstream, #997,
 *     or the PR a `wait[pr]` observed — the adopted replacement when the awaited one closed unmerged, #1887);
 *     an `artifact` fact reads the `resolvedArtifact` bind (mirroring the `capability`/`pr` probe
 *     binds); anything else reads the probe's `detail`.
 *   • `human` (delivery-human) — an `artifact` fact reads `humanEmitArtifact`; anything else reads
 *     `humanEmitValue` (the generic typed-emit form's captured value).
 *   • `agent`/`connector` — the body's job worker returns the value under the fact's own name.
 * Deterministic and total over the closed kind set. */
function factSourceVar(kind: DeliveryNode["kind"], fact: DeliveryFact): string {
  switch (kind) {
    case "wait":
      return isWaitReservedFactName(fact.name)
        ? fact.name
        : fact.type === "pr"
            ? "closingPr"
            : fact.type === "artifact"
              ? "resolvedArtifact"
              : "detail";
    case "human":
      return fact.type === "artifact" ? "humanEmitArtifact" : "humanEmitValue";
    case "agent":
    case "connector":
      return fact.name;
    default:
      return assertNever(kind, "factSourceVar");
  }
}

/** A FEEL string literal (raw, with literal double-quotes). XML-attribute escaping and delimiter
 * choice are handled by `attr` at emit time — do NOT pre-escape here, or the quote is hidden from
 * `attr`'s single-quote-delimiter heuristic and gets double-encoded. */
function feelStr(value: string): string {
  return JSON.stringify(value);
}

/** Render a guard `equals` literal (S7) as its FEEL form — a string becomes a `"…"` literal, a number
 * its decimal, a boolean `true`/`false`. `undefined` renders as `""` so it can double as a stable sort
 * key for edges without a guard. Deterministic and total over the `string|number|boolean` scalar set. */
function feelLiteral(value: string | number | boolean | undefined): string {
  if (typeof value === "string") return feelStr(value);
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return "";
}

/** The FEEL predicate a guarded edge (S7) contributes to its exclusive-split flow condition — e.g.
 * `n0_result = "breaking"` — comparing the producer's published `<element>_<fact>` variable to the
 * edge's `equals` literal. `when` names `<fromNode>.<fact>` (validated: a scalar fact of this edge's
 * producer), so the variable is `<producerElement>_<fact>`. Returns `undefined` for a plain or default
 * edge (no `when`). Deterministic. */
function guardConditionPart(
  edge: ResolvedDeliveryEdge,
  elementById: ReadonlyMap<string, string>,
  nodeFacts: ReadonlyMap<string, ReadonlySet<string>>,
): string | undefined {
  if (edge.when === undefined || edge.default === true) return undefined;
  const { fact } = resolveDeliveryFrom(edge.when, nodeFacts);
  if (fact === undefined) return undefined;
  const producerElement = elementById.get(edge.fromNode) ?? edge.fromNode;
  return `${producerElement}_${fact} = ${feelLiteral(edge.equals)}`;
}

/** One sequence flow in the compiled process — `source`/`target` are element ids, `name` an optional
 * (fact / guard) label. `condition` is a FEEL boolean guard rendered as a `<bpmn:conditionExpression>`
 * child (S7 guarded edge); `isDefault` marks the exclusive split's default (else) flow, whose id the
 * split gateway carries as its `default` attribute. */
interface Flow {
  id: string;
  source: string;
  target: string;
  name?: string;
  condition?: string;
  isDefault?: boolean;
}

/** One late-binding input a consumer node receives (S4): the producer node's business id, the
 * referenced emitted fact name, and the flat parent variable (`<producerElement>_<fact>`) the
 * producer's output mapping publishes the observed value into. */
interface BoundInput {
  fromNode: string;
  fact: string;
  producerElement: string;
  /** Issue #1028: the producer is a skip-capable node (agent / wait / connector), so its published
   * `<producerElement>_status` can mark the fact as coming from a SKIPPED producer (see
   * {@link producerSkippedFeel}). */
  producerCanSkip: boolean;
  /** The producer is an agent (its skip marker is its published `status`, else {@link nodeSkippedVar}). */
  producerIsAgent: boolean;
}

/** Issue #1028: the root variable an `agent` node publishes its self-reported `status` into, so a
 * downstream consumer can tell "the producer SKIPPED (found nothing to do, opened no PR)" apart from
 * "the producer's fact is merely unbound". `status` is a reserved agent emit name
 * (`reservedDeliveryFactNames`), so `<element>_status` never collides with a published emit. */
export function agentStatusVar(element: string): string {
  return `${element}_status`;
}

/** The agent status that marks a node as skipped: nothing to do, so its downstream facts stay null and
 * the nodes bound to them complete as no-ops instead of incident-ing / polling a null target (#1028). */
export const AGENT_SKIPPED_STATUS = "skipped";

/** FEEL true iff THIS wait was satisfied as skipped (its node-local typed `waitSkipped` flag). The ONE
 * predicate the wait's skip marker, its null-on-skip emits and its ready exits share. */
const WAIT_SKIPPED_FEEL = "(is defined(waitSkipped) and waitSkipped = true)";

/** FEEL true iff THIS connector completed as a skip no-op (its node-local `connectorOutcome`). The ONE
 * predicate the connector's skip marker and its null-on-skip emits share. */
const CONNECTOR_SKIPPED_FEEL = `(is defined(connectorOutcome) and connectorOutcome = ${feelStr(AGENT_SKIPPED_STATUS)})`;

/** Issue #1028 (PR #1302 review): the root boolean a `wait`/`connector` node publishes when it completed
 * as SKIPPED, so skip provenance propagates transitively (agent → wait → wait/connector). Deliberately
 * NOT `<element>_<name>`-shaped: elements are `n<i>`, so `nodeSkipped_<el>` can never collide with a
 * published `<element>_<fact>` emit (a wait/connector MAY emit a fact named `status`). */
export function nodeSkippedVar(element: string): string {
  return `nodeSkipped_${element}`;
}

/** FEEL that is `true` iff the bound fact's producer completed as skipped: an agent that reported
 * `status: "skipped"`, or a wait/connector that published its {@link nodeSkippedVar} marker. */
function producerSkippedFeel(b: BoundInput): string {
  if (!b.producerIsAgent) {
    const m = nodeSkippedVar(b.producerElement);
    return `(is defined(${m}) and ${m} = true)`;
  }
  const v = agentStatusVar(b.producerElement);
  return `(is defined(${v}) and ${v} = ${feelStr(AGENT_SKIPPED_STATUS)})`;
}

/** A compiled node's structural fixtures: its own BPMN `element` id, and — when it has >1 downstream
 * or >1 upstream — the fork/join gateway that fans its flow out/in. `entry` is the id upstream flows
 * target (the join, else the element); `exit` is the id downstream flows leave from (the fork, else
 * the element). `forkExclusive`/`joinExclusive` select an EXCLUSIVE gateway (S7): a guarded-split
 * source forks on an `exclusiveGateway` (data-based branch), and a fan-in reconverging exclusive
 * branches joins on an `exclusiveGateway` (first-token-proceeds) rather than a parallel AND-join. */
interface NodeWiring {
  node: DeliveryNode;
  element: string;
  forkGateway?: string;
  joinGateway?: string;
  forkExclusive: boolean;
  joinExclusive: boolean;
  entry: string;
  exit: string;
  /** Facts this node's outgoing edges route on (`when` guards). A `skipped` agent is NOT exempted from
   * populating a required emit in this set — a null routing fact would match no exclusive-split arm
   * (e.g. an exhaustive `== true`/`== false` split with no default) and strand the run (PR #1302). */
  guardFacts: ReadonlySet<string>;
  /** Required emits a `skipped` agent may leave null: only those whose EVERY consumer is skip-aware
   * (see {@link skipExemptEmits}). Any other consumer still needs the non-null producer gate. */
  skipExemptFacts: ReadonlySet<string>;
  /** An agent step that opens a new PR, so it asks for a PR slot (issue #2052, {@link opensNewPr}). */
  opensPr: boolean;
}

/** Fetch a key that MUST be present (every node id was registered in the map above). Returns the
 * value without a type assertion, throwing on the impossible missing case. */
function mustGet<K, V>(map: ReadonlyMap<K, V>, key: K): V {
  const value = map.get(key);
  if (value === undefined) throw new Error(`compileDeliveryGraph: missing map entry for ${String(key)}`);
  return value;
}

/** The compiler result BEFORE diagram-interchange layout: everything the generated
 * `CompileDeliveryGraphResult` carries EXCEPT the laid-out `bpmn`, plus the `semanticBpmn` (the
 * pre-layout, DI-less BPMN). `compileDeliveryGraphSemantic` produces this cheaply (no
 * `layoutBpmn`); `compileDeliveryGraph` layers the CPU-bound DI layout on top. Because the DI is
 * DERIVED deterministically from `semanticBpmn`, `semanticBpmn` is the canonical content of a graph —
 * the source `deliveryGraphDigest` content-addresses (issue #716). */
export interface CompiledDeliveryGraphSemantic {
  ok: true;
  /** A human-readable mermaid `flowchart` of the resolved graph. */
  diagram: string;
  /** The compiled one-shot BPMN process definition WITHOUT diagram interchange — the canonical,
   * layout-independent content of the graph. Deterministic: same input graph → byte-identical XML. */
  semanticBpmn: string;
  resolved: CompileDeliveryGraphResult["resolved"];
  humanNodes: CompileDeliveryGraphResult["humanNodes"];
  sideEffects: CompileDeliveryGraphResult["sideEffects"];
}

/** A fully-compiled graph — the generated wire result (`diagram`, laid-out `bpmn`, …) PLUS the
 * pre-layout `semanticBpmn` the content digest is taken over. */
export type CompiledDeliveryGraph = CompileDeliveryGraphResult & {
  semanticBpmn: string;
  /** How the DI was laid out — `expanded`, a `collapsed` fallback, or `none` (grid DI) (issue #1005). */
  layout: DeliveryLayoutInfo;
};

/**
 * Validate + compile a delivery graph into a PURE preview WITHOUT the CPU-bound diagram-interchange
 * layout (issue #716). Returns `{ ok:true, diagram, semanticBpmn, resolved, humanNodes, sideEffects }`
 * for a well-formed graph, or `{ ok:false, errors }` (each error path-qualified) for a malformed one.
 * NEVER deploys, dispatches, or mutates anything — safe to call repeatedly. Deterministic: identical
 * input JSON yields byte-identical output.
 *
 * This is the fast path the agent-facing compile/stage doors (`compileDeliveryGraph` /
 * `sequenceIssues` → `compileAndStageDeliveryGraph`) take: staging needs only the content digest (taken
 * over `semanticBpmn`), the mermaid `diagram`, and the resolved model — NOT the laid-out `bpmn`. Skipping
 * `layoutBpmn` (`bpmn-auto-layout`, superlinear in node/edge count — minutes on a 256-node/1024-edge
 * graph) keeps a cold MCP tool call well under the client's per-call timeout instead of tripping a
 * `-32001` that poisons the stateful session (#715). The laid-out `bpmn` is generated lazily, only at the
 * OPERATOR's preview/dispatch time (`previewProposalBpmn` / `dispatchDeliveryGraph`), which is a cockpit
 * action, not an MCP call, and so is not timeout-bound.
 */
export async function compileDeliveryGraphSemantic(
  graph: unknown,
): Promise<CompiledDeliveryGraphSemantic | CompileDeliveryGraphErrors> {
  const validationErrors: DeliveryGraphError[] = validateDeliveryGraph(graph);
  if (validationErrors.length > 0) {
    // Forward every semantic failure verbatim as a wire `{ path, message }` (the stable `code` stays
    // server-side). Nothing is compiled — the agent fixes the exact offending input and re-compiles.
    return { ok: false, errors: validationErrors.map(({ path, message }) => ({ path, message })) };
  }

  // The graph passed the OpenAPI `DeliveryGraph` SHAPE gate (the runtime edge for the typed agent
  // door; `validateDeliveryGraphShape` in the shared text-ingress for the graphJson-string doors) and
  // the semantic validator, so it is safe to narrow to the typed contract. Every field below is
  // well-formed by construction.
  // biome-ignore lint/plugin: validated external body narrowed to its contract after validateDeliveryGraph
  const typed = graph as DeliveryGraph;
  const nodes = [...typed.nodes].sort((a, b) => byCodeUnit(a.id, b.id));
  const edges = Array.isArray(typed.edges) ? typed.edges : [];

  // Resolve every edge's `from` endpoint against the SAME node/fact map the validator checked (shared
  // helper — no drift), then sort edges deterministically by (consumer, producer, fact). Guard fields
  // (`when`/`equals`/`default`, S7) are carried through verbatim so the preview and the compiled
  // gateway conditions derive from one resolved edge.
  const nodeFacts = deliveryNodeFacts(typed);
  const resolvedEdges: ResolvedDeliveryEdge[] = edges
    .map((edge) => {
      const { nodeId, fact } = resolveDeliveryFrom(edge.from, nodeFacts);
      let resolved: ResolvedDeliveryEdge = { from: edge.from, to: edge.to, fromNode: nodeId };
      if (fact !== undefined) resolved = { ...resolved, fromFact: fact };
      if (edge.when !== undefined) resolved = { ...resolved, when: edge.when };
      if (edge.equals !== undefined) resolved = { ...resolved, equals: edge.equals };
      if (edge.default === true) resolved = { ...resolved, default: true };
      return resolved;
    })
    .sort(
      (a, b) =>
        byCodeUnit(a.to, b.to) ||
        byCodeUnit(a.fromNode, b.fromNode) ||
        byCodeUnit(a.fromFact ?? "", b.fromFact ?? "") ||
        byCodeUnit(a.when ?? "", b.when ?? "") ||
        byCodeUnit(feelLiteral(a.equals), feelLiteral(b.equals)),
    );

  // Per-node producer/consumer adjacency (by node id), each sorted + de-duplicated for determinism.
  const producersById = new Map<string, string[]>();
  const consumersById = new Map<string, string[]>();
  for (const node of nodes) {
    producersById.set(node.id, []);
    consumersById.set(node.id, []);
  }
  for (const edge of resolvedEdges) {
    pushUnique(producersById.get(edge.to), edge.fromNode);
    pushUnique(consumersById.get(edge.fromNode), edge.to);
  }
  for (const list of producersById.values()) list.sort(byCodeUnit);
  for (const list of consumersById.values()) list.sort(byCodeUnit);

  // Exclusive-split topology (S7): a node with a GUARDED (`when`) out-edge is an exclusive split; a
  // fan-in that re-converges a split's branches is an exclusive merge. Derived from the ONE shared
  // `analyzeExclusiveTopology` the validator also uses, so gateway-type selection never drifts from the
  // parity the validator enforced. A lone `default: true` edge (no guarded sibling) always fires and is
  // NOT a split; and a node whose guarded + `default` edges all converge on ONE downstream target has
  // no real fan-out either — mirror the validator: key off a guarded `when` fanning to >=2 DISTINCT
  // downstream targets only.
  const splitNodes = exclusiveSplitNodes(resolvedEdges);
  const forwardAdj = new Map<string, string[]>();
  for (const node of nodes) forwardAdj.set(node.id, [...(consumersById.get(node.id) ?? [])]);
  const topology = analyzeExclusiveTopology(
    nodes.map((n) => n.id),
    forwardAdj,
    splitNodes,
  );

  // Assign the deterministic BPMN element id per node (`n0`, `n1`, … in sorted order) plus the
  // fork/join gateway ids any fan-out/fan-in node needs: a PARALLEL fork/join is `gwf<i>`/`gwj<i>`; an
  // EXCLUSIVE split/merge (S7) is `gwx<i>`/`gwm<i>`. Each id space has its own positional counter so the
  // scheme stays deterministic and non-colliding.
  const elementById = new Map<string, string>();
  // PRs handed on by an agent. One observed by a `wait` is usually merged, so it says nothing about the next step.
  const prFacts = new Set(nodes.filter((n) => n.kind === "agent").flatMap((n) => normaliseEmits(n).filter((f) => f.type === "pr").map((f) => `${n.id}.${f.name}`)));
  const wirings: NodeWiring[] = [];
  const wiringById = new Map<string, NodeWiring>();
  let forkSeq = 0;
  let joinSeq = 0;
  let splitSeq = 0;
  let mergeSeq = 0;
  nodes.forEach((node, i) => {
    const element = `n${i}`;
    elementById.set(node.id, element);
    const consumers = consumersById.get(node.id) ?? [];
    const producers = producersById.get(node.id) ?? [];
    const forkExclusive = splitNodes.has(node.id);
    // A fan-in is an EXCLUSIVE merge (first-token-proceeds) iff the canonical branch-context analysis
    // (`analyzeExclusiveTopology`, shared with the validator) classifies it as the arms of ONE split
    // re-converging; a fan-in whose producers share one branch context (including a fork/join inside
    // a single exclusive arm) is a PARALLEL AND-join (issue #1083).
    const joinExclusive = producers.length > 1 && topology.mergeNodes.has(node.id);
    const forkGateway =
      consumers.length > 1 ? (forkExclusive ? `gwx${splitSeq++}` : `gwf${forkSeq++}`) : undefined;
    const joinGateway =
      producers.length > 1 ? (joinExclusive ? `gwm${mergeSeq++}` : `gwj${joinSeq++}`) : undefined;
    const wiring: NodeWiring = {
      node,
      element,
      forkGateway,
      joinGateway,
      forkExclusive: forkGateway !== undefined && forkExclusive,
      joinExclusive: joinGateway !== undefined && joinExclusive,
      entry: joinGateway ?? element,
      exit: forkGateway ?? element,
      guardFacts: producerGuardFacts(node.id, resolvedEdges, nodeFacts),
      skipExemptFacts: skipNullableEmits(node, nodes, resolvedEdges, nodeFacts),
      opensPr:
        node.kind === "agent" &&
        opensNewPr({
          jobType: node.agent.jobType,
          producesPr: agentEnrollmentTarget(node.agent) !== null || normaliseEmits(node).some((f) => f.type === "pr"),
          receivesPr: resolvedEdges.some((e) => e.to === node.id && prFacts.has(`${e.fromNode}.${e.fromFact}`)),
        }),
    };
    wirings.push(wiring);
    wiringById.set(node.id, wiring);
  });

  const roots = nodes.filter((n) => (producersById.get(n.id) ?? []).length === 0);
  const leaves = nodes.filter((n) => (consumersById.get(n.id) ?? []).length === 0);
  const startForkGateway = roots.length > 1 ? "gwf_start" : undefined;
  // The End sink is an exclusive merge when its leaves are mutually-exclusive branch tails (only one
  // fires per run); a parallel AND-join there would deadlock on the untaken branch. The validator has
  // already rejected a leaf set that MIXES conditional and always-firing tails.
  const endExclusive = leaves.length > 1 && topology.endExclusive;
  const endJoinGateway = leaves.length > 1 ? (endExclusive ? "gwm_end" : "gwj_end") : undefined;

  // ── Build the flow list in a DETERMINISTIC order, then assign `f0…` ids positionally ────────────
  const flows: Omit<Flow, "id">[] = [];
  // 1. Start → root(s).
  if (roots.length === 1) {
    flows.push({ source: "Start", target: mustGet(wiringById, roots[0].id).entry });
  } else if (roots.length > 1) {
    flows.push({ source: "Start", target: "gwf_start" });
    for (const root of roots) {
      flows.push({ source: "gwf_start", target: mustGet(wiringById, root.id).entry });
    }
  }
  // 2. Structural fork flows (node → its fork gateway).
  for (const w of wirings) if (w.forkGateway) flows.push({ source: w.element, target: w.forkGateway });
  // 3. Structural join flows (join gateway → node).
  for (const w of wirings) if (w.joinGateway) flows.push({ source: w.joinGateway, target: w.element });
  // 4. Edge flows: producer.exit → consumer.entry, labelled with the referenced fact(s) when
  //    qualified. Collapse edges sharing the same (fromNode → to) endpoints into ONE sequence flow:
  //    `producersById`/`consumersById` (hence the fork/join gateways) are de-duplicated by node id, so
  //    two fact-qualified edges between the same pair (e.g. `a.x -> b` and `a.y -> b`) would otherwise
  //    emit parallel flows between endpoints with no diverging gateway — invalid BPMN that schedules
  //    the consumer more than once. `resolvedEdges` is already sorted by (to, fromNode, fromFact), so
  //    same-endpoint edges are contiguous and their fact labels accumulate in deterministic order. For
  //    a guarded split (S7) the collapsed flow carries the OR of its guard conditions (or is the split
  //    default); the producer's exit is its exclusive gateway.
  const collapsedEdges: { fromNode: string; to: string; facts: string[]; conditions: string[]; isDefault: boolean }[] =
    [];
  for (const edge of resolvedEdges) {
    const last = collapsedEdges[collapsedEdges.length - 1];
    const guardPart = guardConditionPart(edge, elementById, nodeFacts);
    if (last && last.fromNode === edge.fromNode && last.to === edge.to) {
      if (edge.fromFact !== undefined && !last.facts.includes(edge.fromFact)) last.facts.push(edge.fromFact);
      if (edge.default === true) last.isDefault = true;
      if (guardPart !== undefined && !last.conditions.includes(guardPart)) last.conditions.push(guardPart);
    } else {
      collapsedEdges.push({
        fromNode: edge.fromNode,
        to: edge.to,
        facts: edge.fromFact !== undefined ? [edge.fromFact] : [],
        conditions: guardPart !== undefined ? [guardPart] : [],
        isDefault: edge.default === true,
      });
    }
  }
  for (const edge of collapsedEdges) {
    const producer = mustGet(wiringById, edge.fromNode);
    const consumer = mustGet(wiringById, edge.to);
    let flow: Omit<Flow, "id"> = { source: producer.exit, target: consumer.entry };
    // A guard LABEL for the diagram/preview: the fact name(s), else the rendered condition / "default".
    const label =
      edge.facts.length > 0
        ? edge.facts.join(", ")
        : edge.isDefault
          ? "default"
          : edge.conditions.length > 0
            ? edge.conditions.join(" or ")
            : undefined;
    if (label !== undefined) flow = { ...flow, name: label };
    if (edge.isDefault) {
      flow = { ...flow, isDefault: true };
    } else if (edge.conditions.length > 0) {
      flow = { ...flow, condition: `=${edge.conditions.join(" or ")}` };
    }
    flows.push(flow);
  }
  // 5. Leaf(s) → End.
  if (leaves.length === 1) {
    flows.push({ source: mustGet(wiringById, leaves[0].id).exit, target: "End" });
  } else if (leaves.length > 1) {
    const endGateway = endExclusive ? "gwm_end" : "gwj_end";
    for (const leaf of leaves) {
      flows.push({ source: mustGet(wiringById, leaf.id).exit, target: endGateway });
    }
    flows.push({ source: endGateway, target: "End" });
  }
  const numberedFlows: Flow[] = flows.map((f, i) => ({ id: `f${i}`, ...f }));

  // Per-consumer late-binding inputs (S4): for every FACT-QUALIFIED edge, the consumer node receives
  // the producer's emitted fact as a `boundFacts` list entry (`{from,name,value}`), threaded from the
  // flat `<producerElement>_<fact>` variable the producer's output mapping publishes. Grouped by the
  // consumer's element id and sorted (producer element, then fact) for determinism.
  const boundInputsByElement = new Map<string, BoundInput[]>();
  for (const edge of resolvedEdges) {
    if (edge.fromFact === undefined) continue;
    const consumerEl = mustGet(elementById, edge.to);
    const producerEl = mustGet(elementById, edge.fromNode);
    const list = boundInputsByElement.get(consumerEl) ?? [];
    // Issue #1028: every node kind that can complete as SKIPPED (an agent reporting `status: "skipped"`,
    // a wait satisfied as skipped, a connector with nothing to enroll) publishes `<el>_status`, so the
    // skip provenance propagates TRANSITIVELY through a chain (agent → wait → converge/wait).
    const producerKind = nodes.find((n) => n.id === edge.fromNode)?.kind;
    const producerCanSkip = producerKind !== undefined && producerKind !== "human";
    list.push({ fromNode: edge.fromNode, fact: edge.fromFact, producerElement: producerEl, producerCanSkip, producerIsAgent: producerKind === "agent" });
    boundInputsByElement.set(consumerEl, list);
  }
  for (const list of boundInputsByElement.values()) {
    list.sort((a, b) => byCodeUnit(a.producerElement, b.producerElement) || byCodeUnit(a.fact, b.fact));
  }

  // Producer-side required-emit gate (issue #731): the set of a producer's declared emit names that are
  // consumed as a REQUIRED DATA DEPENDENCY downstream — i.e. threaded on a FACT-QUALIFIED edge
  // (`from: "<node>.<fact>"`) into a consumer's connector `payload`/probe `target`. This is the SAME
  // `<producerElement>_<fact>` wiring `boundInputsByElement` derives, keyed by the PRODUCER element so a
  // node can gate its own completion on populating every fact a sibling depends on. A ROUTING emit
  // (referenced only by an edge `when` guard, never as a fact-qualified `from`) is deliberately absent
  // here — those stay optional (omit ⇒ default branch). Grouped by producer element; only set
  // membership is ever queried downstream, so the sets carry no ordering guarantee.
  const requiredEmitsByElement = new Map<string, Set<string>>();
  for (const [nodeId, facts] of requiredEmitsByNodeId(nodes, resolvedEdges)) requiredEmitsByElement.set(mustGet(elementById, nodeId), facts);

  const semanticBpmn = renderBpmn(typed, wirings, numberedFlows, startForkGateway, endJoinGateway, boundInputsByElement, requiredEmitsByElement);
  const diagram = renderMermaid(typed, wirings, resolvedEdges, elementById);
  const resolved = buildResolved(typed, wirings, resolvedEdges, producersById);
  const humanNodes = buildHumanNodes(nodes);
  const sideEffects = buildSideEffects(nodes);

  return { ok: true, diagram, semanticBpmn, resolved, humanNodes, sideEffects };
}

/**
 * Validate + compile a delivery graph into a PURE preview INCLUDING diagram interchange (ADR 0005
 * slice S1). Returns the generated `CompileDeliveryGraphResult` shape (`diagram`, laid-out `bpmn`,
 * `resolved`, `humanNodes`, `sideEffects`) PLUS the pre-layout `semanticBpmn`, or `{ ok:false, errors }`
 * for a malformed graph. NEVER deploys, dispatches, or mutates anything. Deterministic: identical input
 * JSON yields byte-identical output.
 *
 * ASYNC because the final step attaches DIAGRAM INTERCHANGE (`bpmndi:BPMNDiagram`) via the toolkit
 * autolayout (`layoutBpmn` — `bpmn-auto-layout`), the SAME pass every AUTHORED process gets from
 * `npm run layout` (`scripts/layout-bpmn.ts`). This is the one BPMN in the system generated at
 * runtime, so without this it was the only one shipping DI-less — unrenderable in the process
 * explorer (#440). `layoutBpmn` is itself deterministic given identical semantic input, so
 * "same JSON → byte-identical XML" still holds with the diagram included.
 *
 * Callers that only need the content digest / preview (the agent-facing compile+STAGE doors) should
 * use the cheaper {@link compileDeliveryGraphSemantic} instead — layout here is CPU-bound and
 * superlinear (issue #716), so it belongs only on the operator's preview/dispatch/deploy paths that
 * genuinely render or run the BPMN.
 */
export async function compileDeliveryGraph(
  graph: unknown,
  layoutOptions: LayoutWithFallbackOptions = {},
): Promise<CompiledDeliveryGraph | CompileDeliveryGraphErrors> {
  const semantic = await compileDeliveryGraphSemantic(graph);
  if (!semantic.ok) return semantic;
  const { bpmn, layout } = await layoutDeliveryDiagram(semantic.semanticBpmn, layoutOptions);
  return { ...semantic, bpmn, layout };
}

/** Attach diagram interchange (`bpmndi:BPMNDiagram`) to the semantic-only compiled BPMN via the
 * toolkit autolayout — the SAME `layoutBpmn` (`bpmn-auto-layout`) pass `npm run layout` runs over
 * every authored process (`scripts/layout-bpmn.ts`), so there is ONE layout source, not two. Without
 * it, a compiled/running delivery graph rendered positionless in the process explorer (#440).
 *
 * We do NOT return `layoutBpmn`'s serialized output directly: its moddle round-trip re-serializes the
 * semantic model, and in doing so normalizes attribute quoting — a single-quote-delimited attribute
 * with literal double-quotes inside becomes a double-quoted attribute with `&#34;` entities. The
 * compiler deliberately emits FEEL string literals (`boundFacts`) with SINGLE-quote delimiters because
 * the WASM engine deploy path does NOT decode those entities before FEEL parsing (see `attr`), so a
 * round-trip would silently blank every late-bound fact. Instead we keep the compiler's carefully
 * encoded semantic XML BYTE-FOR-BYTE and graft only the computed `<bpmndi:BPMNDiagram>` block(s) onto
 * it — the diagram references element ids `layoutBpmn` leaves untouched, so the graft is sound.
 *
 * `bpmn-auto-layout` is a real runtime dependency of `@nanobpm/urban` (which re-exports `layoutBpmn`),
 * but the toolkit no-ops layout (semantic model unchanged, no DI) when it is somehow absent. That
 * silent no-op is exactly the DI-less bug this fixes, so we FAIL LOUD if the pass produced no diagram.
 * Deterministic given identical input, preserving the compiler's "same JSON → byte-identical XML".
 *
 * The autolayout itself runs OFF the main event loop in a `node:worker_threads` worker, bounded by a
 * timeout (`layoutBpmnOffThread` → `app/layoutOffThread.ts`, issue #854): `layoutBpmn` is superlinear
 * and, run inline here, blocked the whole app (no HTTP, no poll passes) for the entire layout — a hard
 * lock-up on a large graph (#852). This is the ONE place the layout runs, so hoisting it off-thread
 * covers BOTH the dispatch and preview paths that funnel through `compileDeliveryGraph`. */
async function layoutDeliveryDiagram(
  semanticBpmn: string,
  options: LayoutWithFallbackOptions = {},
): Promise<DeliveryLayoutResult> {
  // Degrades expanded → collapsed → grid DI on a layout timeout / LayoutError (issue #1005): a diagram
  // is for humans, so layout alone never fails a preview or a launch.
  return layoutWithFallback(semanticBpmn, options);
}

/** Push `value` into `list` (may be undefined for a dangling target, already reported by the
 * validator) only when not already present — keeps adjacency de-duplicated. */
function pushUnique(list: string[] | undefined, value: string): void {
  if (list && !list.includes(value)) list.push(value);
}

/** Build the resolved/normalised graph — nodes (sorted) with their compiled element id, engine-native
 * called element, typed emits, and sorted `dependsOn`; plus the resolved, sorted edges. */
function buildResolved(
  graph: DeliveryGraph,
  wirings: readonly NodeWiring[],
  edges: readonly ResolvedDeliveryEdge[],
  producersById: ReadonlyMap<string, string[]>,
): CompileDeliveryGraphResult["resolved"] {
  const nodes: ResolvedDeliveryNode[] = wirings.map((w) => {
    const base: ResolvedDeliveryNode = {
      id: w.node.id,
      kind: w.node.kind,
      element: w.element,
      emits: normaliseEmits(w.node),
      dependsOn: [...(producersById.get(w.node.id) ?? [])],
      calledElement: delegateTarget(w.node, w.element),
    };
    return base;
  });
  const resolved: CompileDeliveryGraphResult["resolved"] = { nodes, edges: [...edges] };
  return graph.name !== undefined ? { name: graph.name, ...resolved } : resolved;
}

/** The engine-native delegation target a node's inlined subProcess drives — its job `taskType`
 * (`agent` → the named `senior:*` job; `wait` → `pr.readiness-probe`; `connector` →
 * `pr.delivery-connector`) or, for a `human` node, its per-node user-task element id. Surfaced on the
 * resolved preview so a co-designing agent sees exactly which worker/user-task each node fans out to.
 * Deterministic and total over the closed kind set. */
function delegateTarget(node: DeliveryNode, element: string): string {
  switch (node.kind) {
    case "agent":
      return node.agent.jobType;
    case "human":
      return humanTaskElement(element);
    case "wait":
    case "connector":
      return DELEGATE_TASK_TYPE[node.kind];
    default:
      return assertNever(node, "delegateTarget");
  }
}

/** Redact any credential-bearing URL inside each emit's free-form `description` for the operator-facing
 * preview projection, mirroring the `redactFreeText(trimmedOrEmpty(description))` the BPMN label embeds
 * (`nodeDisplay`). Returns fresh `DeliveryFact` copies (never mutates the source), so the RAW descriptions
 * on the runtime path are untouched (issue #778 review). */
function redactEmitsForPreview(facts: readonly DeliveryFact[]): DeliveryFact[] {
  return facts.map((f) =>
    typeof f.description === "string" ? { ...f, description: redactFreeText(f.description) } : { ...f },
  );
}

/** Extract the human STOP-points (sorted by id) — where the graph pauses for a person/agent, with the
 * instruction, optional attached form, and the typed facts the node will emit. */
function buildHumanNodes(nodes: readonly DeliveryNode[]): DeliveryHumanStop[] {
  const stops: DeliveryHumanStop[] = [];
  for (const node of nodes) {
    if (node.kind !== "human") continue;
    // Redact a credential-bearing URL inside each emit's free-form `description` at its SOURCE, the SAME
    // way `nodeDisplay` embeds it (`redactFreeText(trimmedOrEmpty(description))`): `humanNodes[]` — emits
    // included — is persisted into the staged proposal `preview` and rendered on the Delivery Graphs page
    // (and denormalised into parked-node labels), so a `//user:pass@…` in a fact description would leak
    // unredacted through this operator-facing projection even though the BPMN label path redacts it. The
    // RAW descriptions still reach the runtime `appendPrompt` (`renderEmitContract`) unmodified (#778).
    const stop: DeliveryHumanStop = { nodeId: node.id, emits: redactEmitsForPreview(normaliseEmits(node)) };
    // Redact the operator-facing preview `prompt` at its SOURCE with the SAME display-safe helper
    // `nodeDisplay` renders with: this projection is persisted into the staged proposal `preview` and
    // rendered verbatim on the Delivery Graphs page (and denormalised into the run's parked-node
    // labels), so a URL credential in a human prompt (`//user:pass@…`) must be stripped here too — else
    // it leaks unredacted through the preview even though the BPMN display path redacts it. The runtime
    // user-task prompt seeded via the compiled BPMN `nodeInputs` (`deliveryRunner.buildNodeInput`,
    // `case "human"`) is ALSO redacted the same way — it renders in the parked task's read-only form
    // field, another display surface — so no leak path remains (issue #778 review). `redactFreeText` is
    // a no-op for a credential-free prompt.
    const withPrompt =
      typeof node.human?.prompt === "string" ? { ...stop, prompt: redactFreeText(node.human.prompt) } : stop;
    // The `formKey` is an opaque identifier a modeler/explorer reads verbatim off the staged proposal
    // preview + Delivery Graphs page (and denormalised into parked-node labels), so a credential-bearing
    // formKey (`//user:pass@…`) must be stripped here with the SAME `redactConnectorValue` the BPMN
    // `Form:` documentation (nodeDisplay) and the digest-invisible traversal use — else it leaks
    // unredacted through the preview. The RAW formKey still drives runtime form resolution
    // (`deliveryHuman.ts` reads `node.human.formKey` directly), unmodified (issue #778 review).
    stops.push(
      typeof node.human?.formKey === "string"
        ? { ...withPrompt, formKey: redactConnectorValue(node.human.formKey) }
        : withPrompt,
    );
  }
  return stops;
}

/** Extract the SIDE EFFECTS (sorted by id) the compiled graph will perform — `agent` job runs and
 * `connector` outbound actions. `wait` gates are read-only and `human` stops are surfaced separately,
 * so neither is a side effect. An `agent` node carrying the first-class `converge`/`merge` completion
 * policy (ADR 0006 §3) ALSO lists the enrollment the compiler lowers into its body (issue #962) — the
 * preview must name every side effect an approval authorises, including the implied one. */
function buildSideEffects(nodes: readonly DeliveryNode[]): DeliverySideEffect[] {
  const effects: DeliverySideEffect[] = [];
  for (const node of nodes) {
    if (node.kind === "agent") {
      effects.push({
        nodeId: node.id,
        kind: "agent",
        // Redact a credential-bearing `jobType` at its SOURCE with the display-safe helper `nodeDisplay`
        // uses — this side-effect projection is persisted into the staged proposal preview, an
        // operator-visible surface, so a URL-shaped jobType carrying a secret must not echo verbatim here
        // any more than in the node label/documentation (issue #778 review — thread :1202).
        description: `runs agent job \`${redactConnectorValue(node.agent.jobType)}\``,
      });
      // Issue #962: the `converge`/`merge` policy flags lower to a real convergence enrollment after
      // the agent task (the SAME `submitPr` door an authored `connector[converge*]` drives), so the
      // preview surfaces the implied enrollment alongside the job run — an operator approving this
      // graph authorises BOTH.
      const enrollment = agentEnrollmentTarget(node.agent);
      if (enrollment !== null) {
        effects.push({
          nodeId: node.id,
          kind: "connector",
          description: `enrolls the opened PR into the convergence loop (\`${enrollment}\`)`,
        });
      }
    } else if (node.kind === "connector") {
      // Redact the operator-facing `target`/`dedupeKey` at their SOURCE with the SAME display-safe
      // helper `nodeDisplay` renders with: this projection is persisted into the staged proposal
      // `preview` and rendered on the Delivery Graphs page, so a URL credential in a connector target
      // or dedupe key (`//user:pass@…`) must be stripped here too — else it leaks unredacted through
      // the preview even though the BPMN display path redacts it. The RAW values still reach the
      // runtime connector via the compiled BPMN `nodeInputs`, unmodified (issue #778 review).
      const effect: DeliverySideEffect = {
        nodeId: node.id,
        kind: "connector",
        description: `invokes connector target \`${redactConnectorValue(node.connector.target)}\``,
      };
      effects.push(
        typeof node.connector.dedupeKey === "string"
          ? { ...effect, dedupeKey: redactConnectorValue(node.connector.dedupeKey) }
          : effect,
      );
    }
  }
  return effects;
}

/** Shared empty required-emits set for nodes with no required emits — reused instead of allocating a
 * fresh `new Set()` per such node while rendering. Safe because `requiredEmits` is only ever read
 * (`ReadonlySet`). */
const EMPTY_REQUIRED_EMITS: ReadonlySet<string> = new Set<string>();

/** Render the compiled one-shot BPMN process definition (compile-to-native). Deterministic — element
 * order is fixed (start, gateways, nodes sorted, end) and every id is positional. */
function renderBpmn(
  graph: DeliveryGraph,
  wirings: readonly NodeWiring[],
  flows: readonly Flow[],
  startForkGateway: string | undefined,
  endJoinGateway: string | undefined,
  boundInputsByElement: ReadonlyMap<string, BoundInput[]>,
  requiredEmitsByElement: ReadonlyMap<string, ReadonlySet<string>>,
): string {
  // Precompute incoming/outgoing flow-id maps once (single pass over flows) so BPMN rendering stays
  // linear in the number of flows instead of O(elements * flows) from repeated full-array filtering.
  // Insertion order is preserved, matching the previous per-element filter order.
  const incomingById = new Map<string, string[]>();
  const outgoingById = new Map<string, string[]>();
  const appendTo = (map: Map<string, string[]>, key: string, id: string): void => {
    const list = map.get(key);
    if (list) list.push(id);
    else map.set(key, [id]);
  };
  for (const f of flows) {
    appendTo(incomingById, f.target, f.id);
    appendTo(outgoingById, f.source, f.id);
  }
  const incoming = (elementId: string): string[] => incomingById.get(elementId) ?? [];
  const outgoing = (elementId: string): string[] => outgoingById.get(elementId) ?? [];
  const refs = (tag: string, ids: readonly string[]): string =>
    ids.map((id) => `      <bpmn:${tag}>${id}</bpmn:${tag}>`).join("\n");

  // The default (else) flow id per exclusive-split gateway (S7) — the flow the gateway names in its
  // `default` attribute so an unmatched runtime value takes the else-branch instead of erroring.
  const defaultFlowBySource = new Map<string, string>();
  for (const f of flows) if (f.isDefault) defaultFlowBySource.set(f.source, f.id);

  // Render a diverging/converging gateway. `exclusive` picks `exclusiveGateway` (data-based XOR split /
  // first-token merge, S7) over the parallel AND fork/join; a diverging exclusive gateway carries its
  // `default` flow id when one exists.
  const gateway = (id: string, exclusive: boolean, name: string): string[] => {
    const tag = exclusive ? "exclusiveGateway" : "parallelGateway";
    const def = defaultFlowBySource.get(id);
    const defAttr = def !== undefined ? ` default="${def}"` : "";
    return [
      `    <bpmn:${tag} id="${id}"${defAttr} name="${escapeXml(name)}">`,
      refs("incoming", incoming(id)),
      refs("outgoing", outgoing(id)),
      `    </bpmn:${tag}>`,
    ];
  };

  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" ' +
      'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" ' +
      'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
      'xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" ' +
      'xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" ' +
      'xmlns:di="http://www.omg.org/spec/DD/20100524/DI" ' +
      'id="Definitions_delivery_graph" targetNamespace="http://nanobpm.io/nano-workforce">',
  );
  // Issue #1348: the `lock-granted` message every agent step's repo-lock wait subscribes to, correlated
  // on the step's node-local `featureKey` (its node-qualified lock run key).
  if (wirings.some((w) => w.node.kind === "agent")) {
    lines.push(
      `  <bpmn:message id="${DELIVERY_LOCK_GRANTED_MESSAGE_ID}" name="${LOCK_GRANTED_MESSAGE}"><bpmn:extensionElements><zeebe:subscription correlationKey="=featureKey" /></bpmn:extensionElements></bpmn:message>`,
    );
  }
  const processName = graph.name ?? "Delivery graph";
  lines.push(`  <bpmn:process id="${DELIVERY_GRAPH_PROCESS_ID}" name="${escapeXml(processName)}" isExecutable="true">`);
  // Issue #2053: every job of the graph carries the run's priority.
  lines.push(`    <bpmn:extensionElements><zeebe:jobPriorityDefinition priority="${escapeXml(JOB_PRIORITY_EXPRESSION)}" /></bpmn:extensionElements>`);

  // Start event.
  lines.push('    <bpmn:startEvent id="Start" name="Graph opened">');
  lines.push(refs("outgoing", outgoing("Start")));
  lines.push("    </bpmn:startEvent>");

  // Start fork gateway (fan-out to multiple roots) — always a PARALLEL fork: Start unconditionally
  // activates every independent root.
  if (startForkGateway) {
    lines.push(...gateway(startForkGateway, false, "fan out to roots"));
  }

  // Node elements (sorted), each preceded by its join gateway and followed by its fork gateway. An
  // exclusive split's fork (S7) is an `exclusiveGateway` with guard conditions on its out-flows; an
  // exclusive-merge's join is a first-token `exclusiveGateway`.
  for (const w of wirings) {
    if (w.joinGateway) {
      lines.push(...gateway(w.joinGateway, w.joinExclusive, `join into ${w.node.id}`));
    }
    lines.push(
      renderNodeElement(
        w,
        incoming(w.element),
        outgoing(w.element),
        boundInputsByElement.get(w.element) ?? [],
        requiredEmitsByElement.get(w.element) ?? EMPTY_REQUIRED_EMITS,
      ),
    );
    if (w.forkGateway) {
      lines.push(...gateway(w.forkGateway, w.forkExclusive, `fan out of ${w.node.id}`));
    }
  }

  // End join gateway (fan-in from multiple leaves) + end event. Exclusive when the leaves are
  // mutually-exclusive branch tails (S7), else a parallel AND-join.
  if (endJoinGateway) {
    lines.push(...gateway(endJoinGateway, endJoinGateway.startsWith("gwm"), "join leaves"));
  }
  lines.push('    <bpmn:endEvent id="End" name="Graph complete">');
  lines.push(refs("incoming", incoming("End")));
  lines.push("    </bpmn:endEvent>");

  // Sequence flows. A guarded flow (S7) carries a `<bpmn:conditionExpression>` FEEL child; the default
  // flow is unconditional (the gateway names it). Condition text uses LITERAL double-quotes for FEEL
  // string literals (the authored-BPMN convention, e.g. `=status = "converged"`) — text content is not
  // subject to the attribute entity-decoding hazard, and the compiler grafts DI without re-serializing
  // this XML, so the literal quotes survive to deploy.
  for (const f of flows) {
    const nameAttr = f.name !== undefined ? ` name="${escapeXml(f.name)}"` : "";
    if (f.condition !== undefined) {
      lines.push(
        `    <bpmn:sequenceFlow id="${f.id}"${nameAttr} sourceRef="${f.source}" targetRef="${f.target}">` +
          `<bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${escapeXmlText(f.condition)}</bpmn:conditionExpression>` +
          "</bpmn:sequenceFlow>",
      );
    } else {
      lines.push(
        `    <bpmn:sequenceFlow id="${f.id}"${nameAttr} sourceRef="${f.source}" targetRef="${f.target}" />`,
      );
    }
  }

  lines.push("  </bpmn:process>");
  lines.push("</bpmn:definitions>");
  // Drop empty ref lines (nodes/events with no incoming or outgoing) so the output stays clean.
  return `${lines.filter((l) => l.length > 0).join("\n")}\n`;
}

/** The first non-empty line of a (possibly multi-line) string, trimmed and length-capped for use as a
 * concise element label. Returns `""` for a blank/undefined input; a line longer than `cap` is
 * truncated with an ellipsis. Truncation is by Unicode CODE POINT (`Array.from`), not UTF-16 code unit,
 * so slicing never splits an astral character (emoji etc.) into an unpaired surrogate — an unpaired
 * surrogate survives {@link stripXmlInvalidChars} and would make the emitted BPMN not well-formed.
 * The first-non-empty test is on each line's SANITIZED content ({@link stripXmlInvalidChars}), so a line
 * that is ONLY XML-forbidden control characters (which the renderer strips to nothing) is skipped rather
 * than selected — otherwise a prompt of only `\x01` would be chosen and render as a blank ` · <id>`
 * label instead of falling back to the job type / `Human decision`. The RAW (unsanitised) line is
 * returned for mixed text — the renderer sanitises it (issue #778 review). Deterministic. */
function firstLine(value: string | undefined | null, cap = 72): string {
  if (typeof value !== "string") return "";
  const line = value.split(/\r?\n/).map((l) => l.trim()).find((l) => stripXmlInvalidChars(l).trim().length > 0) ?? "";
  const points = Array.from(line);
  return points.length > cap ? `${Array.from(points.slice(0, cap - 1)).join("").trimEnd()}…` : line;
}

/** Trim an optional value to a non-blank string, or `""` when absent/blank. */
function trimmedOrEmpty(value: unknown): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : "";
}

/** The runtime-effective node `timeout` fingerprint: the SAME normalisation the runtime applies
 * (`isoDuration` in `deliveryRunner` — trim + upper-case a valid ISO-8601 duration, else fall back to
 * the run-level default). A valid duration collapses whitespace/case variants that drive the identical
 * SLA (`"PT1H"`/`"PT1H "`/`"pt1h"` → `"PT1H"`); a malformed one (including an XML-invalid-char variant
 * like `"PT1H\x01"`) collapses to the `""` fallback sentinel — genuinely different from a valid value.
 * A non-string stays as-is so the caller's `typeof raw === "string"` guard skips an absent timeout
 * (issue #778 review — thread :1307). */
function normaliseNodeTimeout(value: string | undefined | null): string | undefined | null {
  return typeof value === "string" ? isoDuration(value, "") : value;
}

/** A runtime plain-object narrowing used where a statically-typed field may LIE at runtime because no
 * validator constrained its shape — notably a connector `payload`, whose schema is a forward-declared
 * `additionalProperties:true` stub the semantic validator does NOT shape-check (issue #778 review). A
 * bare primitive (`42`) or an array is NOT a record, so callers must gate on this before an `in`/`Object.keys`
 * probe that would otherwise THROW on a primitive. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** URL-only credential redaction relocated to the low-level graph module ({@link redactConnectorValue}
 * in `deliveryGraph.ts`) so the DISPLAY path here and `validateDeliveryGraph`'s reject/error path share
 * ONE redactor — no drift surface (issue #778 review). */

/** A human-readable label for a connector node's `target`. The converge-enrollment vocabulary
 * (`convergeTargets.ts`) maps to intent-revealing phrases; any other (forward-declared) target is shown
 * through {@link redactConnectorValue} — an opaque identifier (`slack:#releases`) survives unchanged, but
 * a credential-bearing URL (`//user:pass@…`, `?token=…`) has its secret components stripped so it is
 * never persisted into user-visible BPMN documentation/modeler. Deterministic. */
function humanizeConnectorTarget(target: string): string {
  switch (target) {
    case CONVERGE_TARGET:
      return "Converge PR (review only)";
    case CONVERGE_MERGE_TARGET:
      return "Converge & merge PR";
    case MERGE_MAIN_TARGET:
      return "Merge to main";
    default:
      return `Connector: ${redactConnectorValue(target)}`;
  }
}

/** Render a probe's `match` predicate as a compact `k=v, k=v` description (declared fields only).
 * Three fields are FREE-FORM, user-supplied secret-bearing values — `verifyCommand` (an arbitrary shell
 * command the capability probe runs at the gate boundary) and `bodyIncludes`/`stdoutIncludes` (arbitrary
 * response-body / stdout substrings that can carry response tokens) — so they are never surfaced in the
 * user-visible name/documentation; only a fixed `<redacted>` placeholder appears while the raw value
 * survives in the runtime probe config. Every other declared field is a structured/enumerable predicate,
 * but not all are safe to interpolate verbatim — a free-form string predicate (`capabilityRef`,
 * `package`, `checkName`, …) can carry a credential-bearing URL (`//user:pass@host#274`, which
 * `parseProbe` accepts for its trailing id), so each is run through {@link redactConnectorValue} (a
 * URL-only redactor: an ordinary `status=200`/`checkName=build` passes through untouched, a URL has its
 * credential stripped). The raw value still survives in the runtime probe config; any value the display
 * redacts is fingerprinted by `digestInvisibleRawValues` so the digest/run-key stays faithful. Fields are
 * emitted in a STABLE code-unit key order (not the caller's JSON insertion order) so two semantically
 * identical graphs render byte-identically — preserving the compiler's determinism/digest guarantee.
 * (Issue #778 review.) */
const REDACTED_MATCH_FIELDS: ReadonlySet<string> = new Set(["verifyCommand", "bodyIncludes", "stdoutIncludes"]);
/** The DECLARED `ProbeMatch` fields (app/readiness.ts). `validateDeliveryGraph` does NOT reject an
 * unknown extra `wait.match` key, so a text-ingress graph can smuggle an arbitrary attacker-named key
 * whose value would otherwise be rendered VERBATIM into the user-visible preview/documentation here (a
 * credential-leak channel — an unknown key bypasses the `REDACTED_MATCH_FIELDS` set entirely). Only these
 * declared, enumerable predicate fields are rendered; any other key is dropped from the display (the raw
 * value still survives untouched in the runtime probe config). Keep in sync with `ProbeMatch`. */
const DECLARED_MATCH_FIELDS: ReadonlySet<string> = new Set([
  "status",
  "bodyIncludes",
  "exitCode",
  "stdoutIncludes",
  "version",
  "conclusion",
  "checkName",
  "capabilityRef",
  "package",
  "verifyCommand",
  "prState",
  "epicState",
  "issueState",
  "includePrereleases",
]);

/** The declared `wait.match` fields `parseMatch` (`app/readiness.ts`) reads through `num()` — a value of
 * any OTHER type coerces to `undefined` (the predicate is treated as UNSET). Every other declared field is
 * read through `str(v).trim()`, so a numeric `conclusion:1` and a string `conclusion:"1"` coerce to the
 * SAME probe value (`"1"`) and parse IDENTICALLY. `describeProbeMatch` renders `String(v)`, so both also
 * render `conclusion=1` — genuinely one identity, NOT a fork. Only a `num()`-backed field forks
 * invisibly: a numeric `status:200` and a string `status:"200"` render IDENTICALLY (`status=200`) yet
 * parse DIFFERENTLY (`200` vs. unset/any-2xx). `matchValueTypeMismatch` flags EXACTLY that numeric-field
 * cross-type case so it is fingerprinted; a string-field cross-type value is runtime-equivalent and must
 * NOT be flagged, or two identical graphs fork their stable run key and double-dispatch (issue #778
 * review — thread deliveryGraphCompiler.ts:1251). */
const NUMERIC_MATCH_FIELDS: ReadonlySet<string> = new Set(["status", "exitCode"]);
function matchValueTypeMismatch(key: string, value: unknown): boolean {
  // ONLY `num()`-backed fields are type-sensitive: a non-number coerces to "unset" (any-2xx), a
  // runtime-distinct meaning that renders identically. Every string field runs through `str(v).trim()`,
  // so a number and its string twin are the SAME probe — never a fork. Unknown keys are `parseMatch`-inert.
  return NUMERIC_MATCH_FIELDS.has(key) && typeof value !== "number";
}
/** The per-kind `match` field whose AUTHORED value equals the runtime matcher's DEFAULT — i.e. writing
 * it explicitly is behaviourally identical to OMITTING it. `matchPr` defaults `prState` to `"merged"`,
 * `matchEpic` defaults `epicState` to `"merged"`, `matchGithubCheck` defaults `conclusion` to
 * `"success"`, and `matchCommand` defaults `exitCode` to `0` (`readiness.ts`). Rendering an authored
 * default into the display doc forks `semanticBpmn`/the digest from the omitted-but-equivalent graph, so
 * two runtime-identical encodings get DISTINCT digests/run keys and dispatch TWICE instead of colliding
 * as `alreadyRunning`. {@link describeProbeMatch} drops a field equal to its kind's default so the two
 * collapse (issue #778 review — thread deliveryGraphCompiler.ts:1267). Only the fields whose matcher
 * reads a SCALAR default belong here: `http`'s `status` default is "any 2xx" (not a value), and `npm`'s
 * `version` default is the target's own `pkg@version` (not a constant), so neither has an
 * omitted-equivalent scalar. */
const EFFECTIVE_MATCH_DEFAULT: ReadonlyMap<string, { field: string; value: string | number }> = new Map([
  ["pr", { field: "prState", value: "merged" }],
  ["epic", { field: "epicState", value: "merged" }],
  ["issue", { field: "issueState", value: "completed" }],
  ["github-check", { field: "conclusion", value: "success" }],
  ["command", { field: "exitCode", value: 0 }],
]);
/** True when `[key,value]` is `kind`'s defaulted match field carrying exactly the runtime default — so
 * rendering it would spuriously fork the digest from the omitted-equivalent graph. String defaults are
 * compared trimmed (the matcher/`parseMatch` trim), numeric defaults by strict number equality (a
 * type-mismatched `"0"`/`"5"` is NOT collapsed here — {@link matchValueTypeMismatch} already fingerprints
 * it as digest-invisible). */
function matchFieldIsEffectiveDefault(kind: string, key: string, value: unknown): boolean {
  const def = EFFECTIVE_MATCH_DEFAULT.get(kind);
  if (!def || def.field !== key) return false;
  if (typeof def.value === "number") return typeof value === "number" && value === def.value;
  return typeof value === "string" && value.trim() === def.value;
}
/** True when `value` is a string whose runtime-normalized (trimmed) form is EMPTY — `parseMatch`
 * (`app/readiness.ts`) reads every string predicate through `str(v).trim() || undefined`, so a `""` or
 * whitespace-only value coerces to `undefined`, i.e. it is runtime-equivalent to OMITTING the field.
 * Rendering it anyway (e.g. `bodyIncludes=<redacted>` for a redacted field, or `version=` for a plain
 * one) would fork `semanticBpmn`/the run key from the omitted-equivalent graph and double-dispatch, so
 * {@link describeProbeMatch} drops it (issue #778 review — thread deliveryGraphCompiler.ts:1254). Numbers/
 * booleans are never "empty" and pass through untouched. */
function matchValueRuntimeEmpty(value: unknown): boolean {
  return typeof value === "string" && value.trim() === "";
}
function includePrereleasesEnabled(v: unknown): boolean {
  return v === true || (typeof v === "string" && v.trim().toLowerCase() === "true");
}
function describeProbeMatch(kind: string, match: Extract<DeliveryNode, { kind: "wait" }>["wait"]["match"]): string {
  if (match === undefined || match === null) return "";
  // Render the NORMALISED (trimmed) string value — `parseMatch` (`readiness.ts`) trims each string
  // predicate before the worker uses it, so a padded `version:" 1.2.3 "` and `"1.2.3"` probe the same
  // value. Rendering the raw value would leave the whitespace in `semanticBpmn`, forking the digest/run
  // key from the trimmed-equivalent graph while both run the identical match (issue #778 review — thread
  // deliveryGraphCompiler.ts:1206). Non-string values (numbers/booleans) are shown as-is. A field whose
  // authored value equals its kind's runtime DEFAULT ({@link matchFieldIsEffectiveDefault}) is DROPPED —
  // writing e.g. `prState:"merged"` explicitly is identical to omitting it, so surfacing it would fork the
  // digest from the omitted-equivalent graph and double-dispatch (issue #778 review — thread :1267). A
  // string predicate whose trimmed value is EMPTY ({@link matchValueRuntimeEmpty}) is likewise DROPPED —
  // `parseMatch` coerces it to `undefined`, so it too is omitted-equivalent (issue #778 review — thread :1254).
  // `includePrereleases` is a boolean OPT-IN: `parseMatch` reads it as true only for `true`/"true"
  // (case-insensitive), anything else is the stable-only default. Normalise it to that effective value so
  // `true` forks the digest from false/omitted, while false and omission stay one identity (#1518 review).
  return Object.entries(match)
    .map(([k, v]): [string, unknown] => (k === "includePrereleases" ? [k, includePrereleasesEnabled(v) ? true : undefined] : [k, v]))
    .filter(([k, v]) => v !== undefined && v !== null && DECLARED_MATCH_FIELDS.has(k) && !matchValueRuntimeEmpty(v) && !matchFieldIsEffectiveDefault(kind, k, v))
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([k, v]) => `${k}=${REDACTED_MATCH_FIELDS.has(k) ? "<redacted>" : redactConnectorValue(typeof v === "string" ? v.trim() : String(v))}`)
    .join(", ");
}

/** The SINGLE source of a compiled node's human-readable display (issue #778): a concise `name` label
 * derived from the node's typed config — with the node `id` retained as a stable ` · <id>` suffix for
 * correlation (edges/logs/DI reference ids) — plus a longer `documentation` string rendered as the
 * flow element's `<bpmn:documentation>` child. BOTH the subProcess wrapper and its inner task read
 * their name from here (they must NOT compute names independently — derivation over duplication).
 * Deterministic and total over the closed kind union. */
export function nodeDisplay(node: DeliveryNode): { name: string; documentation: string } {
  const id = node.id;
  const emitsLabel = normaliseEmits(node)
    // Include a display-safe (URL-credential-redacted) `description`: the runtime `appendPrompt`
    // (`renderEmitContract`) embeds each fact's `description`, so two graphs differing ONLY in an emit
    // description dispatch DIFFERENT instructions — omitting it here would collapse them to one
    // `semanticBpmn`/digest and let keyless dispatch reuse the wrong prompt. A credential-bearing
    // description is redacted (and additionally flagged lossy by {@link graphCarriesRedactedSecrets})
    // (issue #778 review). */
    .map((e) => {
      const desc = redactFreeText(trimmedOrEmpty(e.description));
      return `${e.name} (${e.type})${desc ? ` — ${desc}` : ""}`;
    })
    .join(", ");
  const withId = (label: string): string => `${label} · ${id}`;
  switch (node.kind) {
    case "agent": {
      const a = node.agent;
      const policy = a.merge ? "converge+merge" : a.converge ? "converge" : "";
      const base = firstLine(typeof a.prompt === "string" ? redactFreeText(a.prompt) : a.prompt) || redactConnectorValue(a.jobType);
      const label = policy ? `${base} & ${policy}` : base;
      const doc: string[] = [`Agent job: ${redactConnectorValue(a.jobType)}`];
      const repo = trimmedOrEmpty(a.repository);
      const branch = trimmedOrEmpty(a.baseBranch);
      if (repo || branch) doc.push(`Target: ${repo || "(run repo)"}${branch ? `@${branch}` : ""}`);
      if (policy) doc.push(`Policy: ${policy}`);
      if (emitsLabel) doc.push(`Emits: ${emitsLabel}`);
      const agentTimeout = normaliseNodeTimeout(a.timeout);
      if (agentTimeout) doc.push(`Timeout: ${agentTimeout}`);
      const prompt = trimmedOrEmpty(a.prompt);
      if (prompt) doc.push(`Prompt: ${redactFreeText(prompt)}`);
      return { name: withId(label), documentation: doc.join("\n") };
    }
    case "connector": {
      const c = node.connector;
      // TRIM the target — the connector worker (`workers/delivery-connector/worker.ts`) trims `vars.target`
      // before matching the reserved converge/merge vocabulary AND before dispatch, so a padded
      // `" converge-merge "` executes as `converge-merge`. Humanising/redacting the RAW value would miss
      // the reserved-target switch (rendering the generic `Connector: converge-merge` instead of the
      // descriptive `Converge & merge PR`) and fork the `semanticBpmn`/digest from the trimmed-equivalent
      // graph that dispatches identically (issue #778 review — thread deliveryGraphCompiler.ts:1277).
      const target = c.target.trim();
      const doc: string[] = [`Connector target: ${redactConnectorValue(target)}`];
      if (trimmedOrEmpty(c.dedupeKey)) doc.push(`Dedupe key: ${redactConnectorValue(trimmedOrEmpty(c.dedupeKey))}`);
      // TRIM the bound `payload.pr` — but ONLY for a CONVERGE target. `resolveConvergePr`/`parsePr`
      // (`deliveryConnector`/`readiness`) trim `payload.pr` before matching, so for a converge/converge-merge
      // connector a padded `" impl.pr "` and `"impl.pr"` drive the SAME dispatch and MUST collapse to one
      // display/digest. A GENERIC (forward-declared) connector forwards `payload` UNCHANGED to its worker
      // (`workers/delivery-connector/worker.ts` runs `readConvergeInput` only for `isConvergeTarget(target)`),
      // so `{pr:"  x  "}` and `{pr:"x"}` are DIFFERENT runtime payloads — trimming them for display would
      // collapse two distinct dispatches into one digest and let the keyless dispatch fence reuse the wrong
      // payload (issue #783 review — thread deliveryGraphCompiler.ts:1376). So preserve the RAW `pr` unless
      // this is a converge target.
      const rawPr = c.payload && typeof c.payload.pr === "string" ? c.payload.pr : "";
      const boundPr = isConvergeTarget(target) ? rawPr.trim() : rawPr;
      if (boundPr) doc.push(`PR: ${redactConnectorValue(boundPr)}`);
      if (emitsLabel) doc.push(`Emits: ${emitsLabel}`);
      // Render the CANONICAL timeout (`isoDuration` — trim + upper-case, else the run default), the SAME
      // normalisation the runtime applies, so `pt1h`/`PT1H`/`PT1H ` collapse to one `semanticBpmn`/digest
      // instead of forking the run key on authored casing/whitespace (issue #778 review — thread
      // deliveryGraphCompiler.ts:1243).
      const connectorTimeout = normaliseNodeTimeout(c.timeout);
      if (connectorTimeout) doc.push(`Timeout: ${connectorTimeout}`);
      return { name: withId(humanizeConnectorTarget(target)), documentation: doc.join("\n") };
    }
    case "wait": {
      const p = node.wait;
      // NORMALISE the kind — `parseProbe` trims `wait.kind` before the worker runs the probe, and
      // `digestInvisibleRawValues` fingerprints the trimmed kind, but the label/documentation must trim it
      // too: a padded `" http "` runs the SAME probe as `"http"`, so rendering the raw kind would fork the
      // `semanticBpmn`/digest+name and let a re-stage bypass the idempotency fence and duplicate the run
      // (issue #778 review — thread deliveryGraphCompiler.ts:1296). `redactProbeTargetForDisplay` already
      // trims the kind internally for its command/http branch decision.
      const kind = p.kind.trim();
      const safeTarget = redactProbeTargetForDisplay(p);
      const doc: string[] = [`Readiness probe: ${kind}`, `Target: ${safeTarget}`];
      const match = describeProbeMatch(kind, p.match);
      if (match) doc.push(`Match: ${match}`);
      // `credentialEnv` names a DECLARED env-contract key (validated `isEnvKey`, never a secret value —
      // the secret is read from the ambient env at execution time), yet it is carried raw into the
      // runtime probe config where it selects the HTTP Authorization credential. Surfacing its safe
      // env-key NAME here makes it part of `semanticBpmn`, so two graphs differing only in `credentialEnv`
      // get DISTINCT digests instead of colliding — the content-address stays a faithful identity and
      // keyless dispatch cannot reuse the wrong credential's running instance (issue #778 review).
      if (trimmedOrEmpty(p.credentialEnv)) doc.push(`Credential env: ${trimmedOrEmpty(p.credentialEnv)}`);
      // `parseProbe` defaults an OMITTED `onTimeout` to `escalate` ({@link DEFAULT_ON_TIMEOUT}) and
      // `waitBodyLines` only changes topology for `continue`, so an EXPLICIT `escalate` is behaviourally
      // identical to omitting it. Surfacing it in the doc would fork `semanticBpmn`/the content digest
      // from the omitted-equivalent graph (which `digestInvisibleRawValues` does NOT fingerprint —
      // `trimmedOrEmpty("")` == its display, so it is not pushed), giving two runtime-identical encodings
      // DISTINCT run keys that dispatch TWICE instead of colliding. DROP the effective default after
      // trimming, exactly as {@link matchFieldIsEffectiveDefault} does for default match fields — emit the
      // line only for a non-default (`continue`) routing (issue #778 review — thread
      // deliveryGraphCompiler.ts:1398).
      const onTimeout = trimmedOrEmpty(p.onTimeout);
      if (onTimeout && onTimeout !== DEFAULT_ON_TIMEOUT) doc.push(`On timeout: ${onTimeout}`);
      if (p.poll) {
        // Render the CANONICAL EFFECTIVE poll policy — the SAME `normalizePoll` the runtime applies —
        // NOT the authored fields, so two runtime-EQUIVALENT graphs share one `semanticBpmn`/digest
        // instead of forking the content address on an encoding difference the runtime collapses. The
        // runtime `normalizePoll` (a) falls a sub-1ms / non-numeric `everyMs`/`timeoutMs` back to its
        // default, (b) truncates a fractional value, (c) clamps `everyMs` to `MAX_EVERY_MS`, and (d)
        // defaults an omitted `backoff` to `exponential`. So `poll:{everyMs:0, backoff:"exponential"}`
        // runs IDENTICALLY to an omitted/default poll, yet rendering the raw `every 0ms, exponential
        // backoff` forked the digest — letting a re-stage bypass the idempotency fence and duplicate the
        // run (issue #778 review — thread deliveryGraphCompiler.ts:1414). SUPPRESS each field that equals
        // its effective default (matching the omitted-poll rendering, which shows no line at all), so a
        // graph whose poll normalises entirely to the defaults renders identically to one with no poll.
        const effective = normalizePoll(p.poll);
        const budget: string[] = [];
        if (effective.everyMs !== DEFAULT_EVERY_MS) budget.push(`every ${effective.everyMs}ms`);
        if (effective.timeoutMs !== DEFAULT_TIMEOUT_MS) budget.push(`timeout ${effective.timeoutMs}ms`);
        if (effective.backoff !== DEFAULT_BACKOFF) budget.push(`${effective.backoff} backoff`);
        if (budget.length > 0) doc.push(`Poll: ${budget.join(", ")}`);
      }
      if (emitsLabel) doc.push(`Emits: ${emitsLabel}`);
      return { name: withId(`Wait: ${kind} ${safeTarget}`), documentation: doc.join("\n") };
    }
    case "human": {
      const h = node.human;
      const base = firstLine(typeof h?.prompt === "string" ? redactFreeText(h.prompt) : h?.prompt) || "Human decision";
      const doc: string[] = [];
      const prompt = trimmedOrEmpty(h?.prompt);
      doc.push(prompt ? `Prompt: ${redactFreeText(prompt)}` : "Human decision step");
      if (trimmedOrEmpty(h?.formKey)) doc.push(`Form: ${redactConnectorValue(trimmedOrEmpty(h?.formKey))}`);
      if (emitsLabel) doc.push(`Emits: ${emitsLabel}`);
      return { name: withId(base), documentation: doc.join("\n") };
    }
    default:
      return assertNever(node, "nodeDisplay");
  }
}

/** The raw field values a graph carries that the redacted `semanticBpmn` DROPS or COLLAPSES — i.e. the
 * content that reaches the runtime `nodeInputs` but is NOT faithfully represented in the digest, so two
 * graphs differing ONLY here compile to IDENTICAL `semanticBpmn` → identical digest (issue #778 review,
 * issue #716 content-address). Each entry is namespaced `nodeId\0field\0rawValue` so it also captures
 * WHICH node/field differs. This ONE traversal is the single source of truth for BOTH:
 *   • {@link graphCarriesRedactedSecrets} — non-empty ⇒ the digest is not a faithful identity, so a
 *     keyless dispatch must be disambiguated (Option C), and
 *   • the dispatch run-key ({@link stableProposalRunKey}) — which fingerprints this list ALONGSIDE the
 *     semantic digest, so credential-differing graphs get distinct run-keys while the digest collapses
 *     every compiler-normalised default/reorder (no per-field enumeration to drift).
 * Digest-invisible content is: `user:pass@`/`?query`/`#fragment` URL credentials redacted from a
 * `target`/`prompt`/`dedupeKey`/`formKey`/emit-`description`; a `command`-probe `target`, the free-form
 * `verifyCommand`/`bodyIncludes`/`stdoutIncludes` match secrets (all shown only as `<redacted>`); a
 * non-redacted `match` value whose raw form loses characters to XML-1.0 sanitisation
 * ({@link hasXmlInvalidChars}) at serialisation; and the free-form connector `payload` (only a safe
 * `pr` string is surfaced). Deterministic; reuses the SAME redaction helpers `nodeDisplay` renders
 * with, so the set can never drift from what is actually stripped. */
export function digestInvisibleRawValues(graph: DeliveryGraph): string[] {
  const out: string[] = [];
  // `raw` is digest-invisible when a present string does NOT match the EXACT `display` form `nodeDisplay`
  // embeds in `semanticBpmn` — apply the SAME normalisation (`trimmedOrEmpty`/redaction) the display does,
  // or a difference the display collapses (redaction OR trimmed whitespace) escapes while still reaching
  // the runtime raw.
  const push = (nodeId: string, field: string, raw: string | undefined | null, display: string | undefined | null): void => {
    if (typeof raw === "string" && raw !== display) out.push(`${nodeId}\u0000${field}\u0000${raw}`);
  };
  for (const node of graph.nodes) {
    const id = node.id;
    // Emit `description` is embedded in `emitsLabel` as `redactFreeText(trimmedOrEmpty(description))`
    // (see `nodeDisplay`) AND in the runtime `appendPrompt` (`renderEmitContract`) raw, so a
    // credential-bearing description whose redaction drops content is digest-invisible.
    for (const fact of normaliseEmits(node)) {
      push(id, `emit.${fact.name}.description`, fact.description, redactFreeText(trimmedOrEmpty(fact.description)));
    }
    switch (node.kind) {
      case "agent":
        // Display embeds `redactFreeText(trimmedOrEmpty(prompt))`; the RAW, untrimmed prompt reaches the
        // runtime (`buildNodeInput`), so a leading/trailing-whitespace-only difference is invisible too.
        push(id, "agent.prompt", node.agent.prompt, redactFreeText(trimmedOrEmpty(node.agent.prompt)));
        // `jobType` is a required non-empty string but only shape-validated, so it can smuggle a
        // credential-bearing URL (`//user:pass@host`). The display now redacts it through the SAME
        // `redactConnectorValue` (URL-only) rule, so a redacted jobType whose raw form the digest cannot
        // see reaches the worker verbatim (`cfg("jobType")`) — fingerprint the raw whenever it differs
        // from the redacted display (issue #778 review — thread :1202). An ordinary `senior:feature`
        // is not URL-shaped, so display == raw and nothing is pushed.
        push(id, "agent.jobType", node.agent.jobType, redactConnectorValue(node.agent.jobType));
        // The node `timeout` is embedded in the display doc as `trimmedOrEmpty(timeout)` then XML-
        // serialised (`escapeXml` STRIPS XML-1.0-invalid chars), yet the runtime reads it through
        // `isoDuration(timeout, nodeTimeout)` (deliveryRunner) — which TRIMS + upper-cases a valid value
        // and falls back to the run default on a malformed one. So `"PT1H"`, `"PT1H "`, and `"pt1h"` all
        // drive the SAME runtime SLA and must NOT be distinguished (else a whitespace-only OR case-only
        // re-stage launches a second run), while `"PT1H\x01"` (invalid ⇒ falls back) genuinely differs.
        // Fingerprint the ISO-normalised raw timeout AND compare it against the ISO-normalised form of what
        // the digest actually sees (the XML-sanitised trimmed display value) — normalising BOTH sides, so a
        // lowercase `"pt1h"` (digest sees `"pt1h"`, runtime canonicalises to `"PT1H"`) is NOT falsely marked
        // digest-invisible, while an XML-invalid variant (digest sees `"PT1H"` after the strip but the raw
        // falls back to the default) still is (issue #778 review — thread :1331, over :1307/:1251).
        push(id, "agent.timeout", normaliseNodeTimeout(node.agent.timeout), normaliseNodeTimeout(stripXmlInvalidChars(trimmedOrEmpty(node.agent.timeout))));
        break;
      case "human":
        push(id, "human.prompt", node.human?.prompt, redactFreeText(trimmedOrEmpty(node.human?.prompt)));
        // Runtime form resolution TRIMS an explicit formKey (`resolveHumanForm` in `deliveryHuman.ts`),
        // so a whitespace-only formKey variant has identical compiled form + runtime behaviour. Fingerprint
        // the NORMALISED (trimmed) value — the same value form resolution keys on — so a leading/trailing-
        // whitespace difference does NOT falsely mark the node digest-invisible and re-launch the whole
        // graph; only a genuine redaction difference (a real credential) survives (issue #778 review).
        push(id, "human.formKey", trimmedOrEmpty(node.human?.formKey), redactConnectorValue(trimmedOrEmpty(node.human?.formKey)));
        break;
      case "connector": {
        const c = node.connector;
        // The connector worker TRIMS `vars.target` before reserved-vocab matching AND dispatch, so a
        // whitespace-padded target has identical routing + runtime behaviour. Fingerprint the NORMALISED
        // (trimmed) value the worker keys on — matching the trimmed display — so a padding-only difference
        // does not fork the digest-invisible fingerprint (which would force an idempotencyKey and
        // double-launch a graph the runtime treats identically), while a real credential difference in the
        // trimmed value still survives (issue #778 review — thread deliveryGraphCompiler.ts:1277).
        push(id, "connector.target", trimmedOrEmpty(c.target), redactConnectorValue(trimmedOrEmpty(c.target)));
        // The connector worker TRIMS the authored dedupeKey (`connectorDedupeKey` in `deliveryConnector.ts`,
        // the SINGLE dedupe-key derivation site), so a whitespace-only variant has identical dedupe identity
        // + runtime behaviour. Fingerprint the NORMALISED (trimmed) value the worker keys on, so a trimmed-
        // whitespace difference does NOT falsely mark the node digest-invisible (which would force an
        // idempotencyKey and double-launch a graph the runtime treats identically); only a genuine redaction
        // difference (a real credential) survives (issue #778 review).
        push(id, "connector.dedupeKey", trimmedOrEmpty(c.dedupeKey), redactConnectorValue(trimmedOrEmpty(c.dedupeKey)));
        // The connector `timeout` is digest-invisible the same way an agent's is: displayed as
        // `trimmedOrEmpty(timeout)` then XML-sanitised, but read through `isoDuration(timeout, nodeTimeout)`
        // into the runtime SLA. Fingerprint the ISO-normalised value, compared with the ISO-normalised form
        // of the XML-sanitised display value (normalise BOTH sides) so a whitespace- OR case-only variant
        // collapses while an invalid one stays disambiguated (issue #778 review — thread :1331, over :1307).
        push(id, "connector.timeout", normaliseNodeTimeout(c.timeout), normaliseNodeTimeout(stripXmlInvalidChars(trimmedOrEmpty(c.timeout))));
        // The free-form connector `payload` survives raw into runtime `nodeInputs`, but `nodeDisplay`
        // surfaces at most a single NON-EMPTY string `payload.pr` (redacted). So the display FAITHFULLY
        // represents the payload ONLY when it is exactly `{ pr: <non-empty string> }` whose redaction is
        // a no-op; EVERY other shape leaves content the digest cannot see and is therefore invisible:
        // (a) a non-plain-object payload (a bare `42`/array — on which `"pr" in payload` would THROW, so
        // it MUST be gated before that probe), (b) a present-but-empty object or any extra key beyond
        // `pr`, (c) an omitted / non-string / empty `pr`, or (d) a string `pr` whose redaction drops
        // content. The whole raw payload (canonicalised so key order is not spuriously distinguishing)
        // is the disambiguator — but NORMALISE `pr` (trim) ONLY for a CONVERGE target: `nodeDisplay` and
        // the runtime both read `payload.pr.trim()` there (`resolveConvergePr`/`parsePr`), so a padded
        // credential-bearing `pr` and its trimmed twin are ONE runtime identity and MUST collapse
        // (fingerprinting the untrimmed payload forked their stable run key and double-launched the
        // connector side effect — issue #778 review — thread deliveryGraphCompiler.ts:1484). A GENERIC
        // (forward-declared) connector instead forwards `payload` UNCHANGED to its worker (`readConvergeInput`
        // in `workers/delivery-connector/worker.ts` runs only for `isConvergeTarget`), so `{pr:"  x  "}` and
        // `{pr:"x"}` are DISTINCT runtime payloads that MUST stay disambiguated — trimming them here would
        // collapse two different dispatches into one run key and let the keyless dispatch fence reuse the
        // wrong payload (issue #783 review — thread deliveryGraphCompiler.ts:1376). So trim only when the
        // target is a converge target.
        if (c.payload !== undefined && c.payload !== null) {
          const normalisedPayload =
            isConvergeTarget(trimmedOrEmpty(c.target)) && isRecord(c.payload) && typeof c.payload.pr === "string"
              ? { ...c.payload, pr: c.payload.pr.trim() }
              : c.payload;
          let invisible = true;
          if (isRecord(normalisedPayload)) {
            const keys = Object.keys(normalisedPayload);
            const pr = normalisedPayload.pr;
            invisible = keys.length !== 1 || keys[0] !== "pr" || typeof pr !== "string" || pr === "" || pr !== redactConnectorValue(pr);
          }
          if (invisible) out.push(`${id}\u0000connector.payload\u0000${canonicalJson(normalisedPayload)}`);
        }
        break;
      }
      case "wait": {
        const p = node.wait;
        // `parseProbe` (`readiness.ts`) TRIMS `target` for EVERY kind before the worker keys on it, so a
        // leading/trailing-whitespace-only variant (` run-task ` vs `run-task`) is the SAME runtime probe.
        // For a `command` probe the display is a constant `<redacted>`, so without trimming the fingerprint
        // the digest would fork on that whitespace — a distinct staged run key for an identical runtime
        // probe, bypassing the idempotency fence. Fingerprint the TRIMMED target (all kinds) so it matches
        // the runtime-normalised value (issue #778 review — thread :1372).
        push(id, "wait.target", p.target.trim(), redactProbeTargetForDisplay(p));
        // `credentialEnv` names a DECLARED env-contract key, shown in the doc as `trimmedOrEmpty(...)` then
        // XML-sanitised at serialisation, while the runtime `parseProbe` reads it as `.trim()`. A value
        // carrying an XML-invalid char (`"GITHUB_TOKEN\x01"`) sanitises to the SAME display as valid
        // `"GITHUB_TOKEN"`, so without a fingerprint the malformed graph shares the valid graph's digest and
        // `graphCarriesRedactedSecrets` stays false — letting keyless dispatch short-circuit the malformed
        // proposal onto the valid running instance (and mark it dispatched) even though `parseProbe` would
        // reject the raw value. Fingerprint the trimmed raw against its XML-sanitised form so a whitespace-
        // only variant collapses (runtime trims) while an invalid-char one stays disambiguated (issue #778
        // review — thread :1355).
        push(id, "wait.credentialEnv", trimmedOrEmpty(p.credentialEnv), stripXmlInvalidChars(trimmedOrEmpty(p.credentialEnv)));
        // `kind`/`onTimeout`/`poll.backoff` are shown verbatim in the doc (`Readiness probe: <kind>`,
        // `On timeout: <onTimeout>`, `<backoff> backoff`) then XML-sanitised at serialisation, while the
        // runtime `parseProbe` reads their RAW values. Exactly like `credentialEnv` above, a value carrying
        // an XML-invalid char (`"http\x01"`) sanitises to the SAME display as the valid form, so without a
        // fingerprint the malformed probe shares a valid graph's digest and `graphCarriesRedactedSecrets`
        // stays false — letting keyless dispatch short-circuit the malformed proposal onto the valid
        // running instance (and mark it dispatched) even though `parseProbe` would reject the raw value.
        // Fingerprint each trimmed raw against its XML-sanitised form so a whitespace-only variant collapses
        // (runtime trims) while an invalid-char one stays disambiguated (issue #778 review — thread :1366,
        // same class as the credentialEnv :1355 fingerprint above).
        push(id, "wait.kind", trimmedOrEmpty(p.kind), stripXmlInvalidChars(trimmedOrEmpty(p.kind)));
        push(id, "wait.onTimeout", trimmedOrEmpty(p.onTimeout), stripXmlInvalidChars(trimmedOrEmpty(p.onTimeout)));
        push(id, "wait.poll.backoff", trimmedOrEmpty(p.poll?.backoff), stripXmlInvalidChars(trimmedOrEmpty(p.poll?.backoff)));
        if (p.match) {
          for (const [k, v] of Object.entries(p.match)) {
            if (v === undefined || v === null) continue;
            // A string predicate whose trimmed value is EMPTY is runtime-unset — `parseMatch` coerces a
            // string field through `str(v).trim() || undefined` and a numeric field through `num(v)` (a
            // non-number → undefined), so `""`/`"   "` is omitted-equivalent on EITHER. `describeProbeMatch`
            // now drops it from the display (same digest as the omitted graph), so the run-key fingerprint
            // MUST drop it too — otherwise an empty variant pushes a token the omitted graph does not, forking
            // `stableProposalRunKey` under a shared digest and letting a keyless re-stage double-dispatch
            // (issue #778 review — thread deliveryGraphCompiler.ts:1254).
            if (matchValueRuntimeEmpty(v)) continue;
            // `verifyCommand`/`bodyIncludes`/`stdoutIncludes` are shown only as `<redacted>`; every other
            // match value is shown as `redactConnectorValue(String(v))`, which (a) XML-1.0 sanitisation
            // (`escapeXml`) later STRIPS invalid characters from — so `"1\x01"` and `"1"` share a digest —
            // AND (b) URL-redacts a credential-bearing free-form predicate (`capabilityRef`/`package`/
            // `checkName`) so `//user:pass@host#274` no longer surfaces the secret in the display. Either
            // transform leaves content the digest cannot see while the raw probe config differs; both cases
            // are digest-invisible and the raw value is the disambiguator (issue #778 review — thread :1169).
            if (REDACTED_MATCH_FIELDS.has(k)) {
              // A redacted field is ALWAYS invisible (display is `<redacted>`). `parseMatch` coerces these
              // free-form predicates through `str(v).trim()`, so fingerprint the SAME coercion — a
              // whitespace-only variant AND a number/string cross-type twin (`1` vs `"1"`) both collapse to
              // the one runtime match (an internal invalid char still distinguishes) instead of forking the
              // server-derived run key (issue #778 review — threads :1363 / deliveryGraphCompiler.ts:1251).
              // `v` is guaranteed non-null here; `str` is not exported, so inline `String(v).trim()`.
              out.push(`${id}\u0000wait.match.${k}\u0000${canonicalJson(String(v).trim())}`);
            } else if (matchValueTypeMismatch(k, v)) {
              // A numeric field (`status`/`exitCode`) coerces through `num()`: a real number is a
              // distinct runtime match, but EVERY non-number (`"200"`, `" 200 "`, `"foo"`, `true`)
              // collapses to the SAME `undefined` (unset / any-2xx) match. Fingerprint that CANONICAL
              // coerced value — a constant `null` unset marker — NOT the raw `v`: otherwise two
              // runtime-equivalent non-number twins (`"200"` vs `" 200 "`, which also DISPLAY identically)
              // fork distinct `stableProposalRunKey`s and double-dispatch. The number/string cross-type
              // twin (`200` vs `"200"`) still forks correctly because the number takes the else-branch and
              // pushes nothing, while a genuinely different-DISPLAY string (`"foo"`) already forks via
              // `semanticBpmn` (issue #778 review — thread deliveryGraphCompiler.ts:1616).
              out.push(`${id}\u0000wait.match.${k}\u0000${canonicalJson(null)}`);
            } else {
              // A non-redacted field is shown as `redactConnectorValue(String(v).trim())` — `describeProbeMatch`
              // trims a string predicate before display, and `parseMatch` likewise coerces via
              // `str(v).trim()` — so fingerprint the SAME trimmed form. Comparing/fingerprinting the RAW
              // `String(v)` instead forks the run key for a whitespace-only variant (`" //user:pass@host#1 "`
              // vs its trimmed twin) that parses to the ONE runtime match, so a keyless re-stage double-
              // dispatches an identical graph (issue #778 review — thread deliveryGraphCompiler.ts:1591).
              const tv = typeof v === "string" ? v.trim() : v;
              if (hasXmlInvalidChars(String(tv)) || redactConnectorValue(String(tv)) !== String(tv)) {
                out.push(`${id}\u0000wait.match.${k}\u0000${canonicalJson(tv)}`);
              }
            }
          }
        }
        break;
      }
      default:
        return assertNever(node, "digestInvisibleRawValues");
    }
  }
  // Canonicalise the order so this list is a content IDENTITY, not an ENCODING one. Each entry is fully
  // self-identifying (`nodeId\0field\0raw`), so its position in `graph.nodes` iteration order carries no
  // information — but the run-key fingerprint (`stableProposalRunKey`) canonicalises this array with
  // `canonicalJson`, which PRESERVES array order. The compiler SORTS nodes before emitting `semanticBpmn`,
  // so two graphs differing ONLY in top-level node order share one digest; without this sort their
  // invisible-value lists would differ in order alone, yielding DISTINCT run-keys that double-launch the
  // same logical graph instead of short-circuiting as `alreadyRunning`. Sort by code unit (locale-
  // independent) so the fingerprint is reorder-invariant, matching the digest's node-reorder collapse
  // (issue #778 review). Sorting cannot drop or merge entries, so the emptiness check
  // (`graphCarriesRedactedSecrets`) and the credential-disambiguation are unaffected.
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/** Whether a graph's raw content carries values that redaction/normalisation DROPS from `semanticBpmn`
 * (issue #778 review — Option C): non-empty {@link digestInvisibleRawValues}. Two graphs differing ONLY
 * in such a value compile to IDENTICAL `semanticBpmn` → identical digest, so the digest is NOT a faithful
 * fingerprint for them; a dispatch must then REQUIRE an explicit `idempotencyKey` (or the stable
 * server-side run-key) to disambiguate, instead of silently collapsing the second onto the first's
 * still-running instance. `false` ⇒ the digest is a complete identity and no key is required. */
export function graphCarriesRedactedSecrets(graph: DeliveryGraph): boolean {
  return digestInvisibleRawValues(graph).length > 0;
}

/** Render one node as an EMBEDDED `bpmn:subProcess` — the engine-native delegation unit (Decision 2).
 * Every node inlines a subProcess that shares the parent variable scope (see {@link DELEGATE_TASK_TYPE}
 * for why the bodies are not yet `callActivity` calls into the shared cells — a semantic gap, not the
 * since-lifted WASM `callActivity` constraint). A single outer in/out keeps the compiler's fan-out/fan-in topology clean; the
 * subProcess's own `zeebe:ioMapping` (a) seeds the body its config from `nodeInputs.<element>` (runner-
 * set), (b) threads late-binding `boundFacts` from upstream producers' emitted-fact variables, and (c)
 * publishes this node's declared emits into flat `<element>_<fact>` variables a downstream consumer
 * binds. Every node is bounded (a timeout escalates onto a human-completable user task) and resumable
 * (engine-persisted). The `switch` is EXHAUSTIVE over the closed kind union — the compile-time trust
 * bound. */
function renderNodeElement(
  w: NodeWiring,
  incoming: readonly string[],
  outgoing: readonly string[],
  boundInputs: readonly BoundInput[],
  requiredEmits: ReadonlySet<string>,
): string {
  const el = w.element;
  const display = nodeDisplay(w.node);
  const name = escapeXml(display.name);
  const flowRefs = [
    ...incoming.map((id) => `      <bpmn:incoming>${id}</bpmn:incoming>`),
    ...outgoing.map((id) => `      <bpmn:outgoing>${id}</bpmn:outgoing>`),
  ];
  const io = ioMappingLines(w, boundInputs);
  const inner = innerBodyLines(w, requiredEmits, display.name);
  // `<bpmn:documentation>` is the BPMN-native per-node description (a tooltip/details panel in the
  // explorer/modeler). It is a SEMANTIC child, so it survives the `layoutBpmn` DI graft untouched
  // (unlike a hand-edited DI block). Schema-wise it must be the flow element's FIRST child (before
  // `<extensionElements>`/`<incoming>`), so it slots ahead of the flow refs and io. Omitted when empty.
  const documentation =
    display.documentation.trim() !== ""
      ? [`      <bpmn:documentation>${escapeXml(display.documentation)}</bpmn:documentation>`]
      : [];
  const lines = [
    `    <bpmn:subProcess id="${el}" name="${name}">`,
    ...documentation,
    ...flowRefs,
    "      <bpmn:extensionElements>",
    ...io,
    "      </bpmn:extensionElements>",
    ...inner,
    "    </bpmn:subProcess>",
  ];
  return lines.join("\n");
}

/** The subProcess `<zeebe:ioMapping>` lines (8-space indented, inside `extensionElements`). Inputs
 * pull the body's config from `nodeInputs.<element>` (runner-seeded) plus any late-binding
 * `boundFacts`; outputs publish the node's declared emits into flat `<element>_<fact>` variables.
 * Deterministic — fixed input/output order, positional fact targets. FEEL sources go through `attr`
 * (single-quote delimiter) so embedded string literals survive the engine's deploy path. */
function ioMappingLines(w: NodeWiring, boundInputs: readonly BoundInput[]): string[] {
  const el = w.element;
  const node = w.node;
  const inputs: { source: string; target: string }[] = [];
  const outputs: { source: string; target: string }[] = [];
  const cfg = (field: string): string => `=nodeInputs.${el}.${field}`;
  const guarded = (src: string): string => `=if (is defined(${src})) then ${src} else null`;
  // Null-safe bounded-timeout source (issue #872): the node's boundary timer is `=nodeTimeout`, so a
  // null `nodeInputs.<el>.timeout` seeds a null duration and the engine fires the timer IMMEDIATELY
  // (a ~0.5s escalation that looks like an instant SLA breach). Fall back to the run-level
  // `runNodeTimeout` (seeded by the runner), then to the shared `DELIVERY_NODE_DEFAULT_TIMEOUT`
  // constant (`PT1H`) — the SAME default the runner seeds, so the two never drift (PR #876 review) —
  // so a node released with no per-node timeout always gets a real SLA instead of a zero-length timer.
  const timeoutSource = (): string => {
    const perNode = cfg("timeout").slice(1);
    return `=if (is defined(${perNode}) and ${perNode} != null) then ${perNode} else (if (is defined(runNodeTimeout) and runNodeTimeout != null) then runNodeTimeout else ${feelStr(DELIVERY_NODE_DEFAULT_TIMEOUT)})`;
  };

  // Preflight guard (issue #866): the node body is configured from the runner-seeded root
  // `nodeInputs.<el>`. If that seed is missing (lost root variables), every `cfg(...)` below would
  // silently evaluate to null and the job would run BLIND. A FEEL `assert` as the FIRST subProcess input
  // fails the sub-process ACTIVATION instead: Camunda parity — the element parks `activating` on an
  // io-mapping incident with no job, and resolving it (after restoring the variables) re-evaluates ALL
  // of the subProcess's input mappings and then enters the body, so one resolve restores the whole node
  // config. Agent and connector nodes (the job-backed kinds) carry it.
  if (node.kind === "agent" || node.kind === "connector") {
    inputs.push({ source: nodeInputsPreflightFeel(el), target: NODE_INPUTS_PREFLIGHT_VAR });
  }

  switch (node.kind) {
    case "agent":
      inputs.push({ source: cfg("jobType"), target: "jobType" });
      inputs.push({ source: cfg("appendPrompt"), target: "appendPrompt" });
      inputs.push({ source: timeoutSource(), target: "nodeTimeout" });
      // Issue #1016 review: the work-SLA check cadence (`min(timeout, AGENT_SLA_CHECK_MAX_INTERVAL)`,
      // derived by the runner from the SAME resolved timeout) — falls back to the max interval so a
      // hand-seeded instance still gets a bounded, non-zero cadence.
      inputs.push({ source: `=if (is defined(${cfg("slaCheckEvery").slice(1)}) and ${cfg("slaCheckEvery").slice(1)} != null) then ${cfg("slaCheckEvery").slice(1)} else ${feelStr(AGENT_SLA_CHECK_MAX_INTERVAL)}`, target: "slaCheckEvery" });
      // Issue #1020: the separate, LONGER queue-wait threshold (runner-derived `agentQueueWait`), falling
      // back to the default so a hand-seeded instance never arms a null (instant) timer.
      inputs.push({ source: `=if (is defined(${cfg("queueWait").slice(1)}) and ${cfg("queueWait").slice(1)} != null) then ${cfg("queueWait").slice(1)} else ${feelStr(AGENT_QUEUE_WAIT_DEFAULT)}`, target: "queueWait" });
      // Stage 0 transcript correlation (#543): seed the transcript URL base so the completing fleet
      // worker can append its own jobKey-scoped stream and emit `transcriptUrl` (below). `transcriptUrlBase`
      // is a top-level launch variable (deliveryRunner) — guarded so a hand-seeded instance without it
      // threads null rather than raising a FEEL error.
      inputs.push({ source: guarded(TRANSCRIPT_URL_BASE_VAR), target: TRANSCRIPT_URL_BASE_VAR });
      // Issue #962: the `converge`/`merge` completion policy's connector config (`target`/`dedupeKey`)
      // is deliberately NOT seeded here at subProcess scope — `target`/`dedupeKey` are valid agent emit
      // names, so a subProcess-scoped seed could be overwritten by an agent result (or cleared by the
      // retry reset). The enrollment task binds them on its OWN ioMapping straight from `nodeInputs`
      // (see {@link enrollmentLines}).
      break;
    case "wait": {
      inputs.push({ source: cfg("gateKey"), target: "gateKey" });
      // #548 late-binding: when the authored probe `target` is a `<node>.<fact>` reference to an
      // upstream emitted fact threaded on an incoming edge, rewrite the seeded probe's `target` to the
      // OBSERVED value via FEEL `context put`, so the canonical `agent → connector[converge-merge] →
      // wait[pr, merged]` shape polls the PR the agent opened with NO hardcoded literal. A plain literal
      // target (a real `owner/repo#N` is never `<node>.<fact>`-shaped) can't match a bound ref, so it
      // passes through unchanged. Guarded (`is defined`) so an as-yet-unobserved fact binds NULL rather
      // than raising a FEEL error.
      //
      // The else-branch writes NULL — NOT the authored fact-ref literal (issue #872, PR #876 review).
      // The compiler is the ONLY component that knows whether the target was actually bound; leaving the
      // `<node>.<fact>` reference in place forced the readiness-probe worker to re-derive "unresolved"
      // from a SYNTAX test (`isFactRefTarget`), which cannot tell an unresolved fact-ref from a VALID
      // dotted literal command target (e.g. `check.sh`) and so parked that gate forever. Writing null
      // here is the fail-closed provenance: the worker guards null/blank ONLY, and a dotted literal
      // always reaches its probe verbatim.
      // TRIM the target before the bind match — `parseProbe` (`readiness.ts`) trims `wait.target` before
      // the worker keys on it, and the display/digest render the trimmed form (`p.target.trim()`,
      // deliveryGraphCompiler.ts:1476). Matching the RAW `node.wait.target` here let a padded fact
      // reference (`" open.pr "`) render/digest like the trimmed ref yet SKIP this binding, leaving the
      // runtime with the literal `open.pr` the wait can never resolve (issue #778 review — thread
      // deliveryGraphCompiler.ts:1476). Mirrors the connector's `payload.pr.trim()` normalisation.
      const boundTarget = boundInputs.find((b) => `${b.fromNode}.${b.fact}` === node.wait.target.trim());
      if (boundTarget) {
        const varName = `${boundTarget.producerElement}_${boundTarget.fact}`;
        const probeRef = cfg("probe").slice(1);
        const bound = `context put(${probeRef}, "target", if (is defined(${varName}) and ${varName} != null) then ${varName} else null)`;
        inputs.push({
          source: boundTarget.producerCanSkip
            ? `=(if ${producerSkippedFeel(boundTarget)} then context put(${bound}, "skipped", true) else ${bound})`
            : `=${bound}`,
          target: "probe",
        });
      } else {
        inputs.push({ source: cfg("probe"), target: "probe" });
      }
      inputs.push({ source: cfg("probeTimeout"), target: "probeTimeout" });
      inputs.push({ source: cfg("probePollEvery"), target: "probePollEvery" });
      // PR #1302 review (thread r4946856575): seed `waitSkipped` on the ENCLOSING wait scope too, so the
      // probeLoop's lift lands HERE (node-local) instead of escaping to the shared run root, where a
      // later wait whose loop times out (final probe / human resume never writes it) would inherit a
      // stale `true` and suppress its valid emits.
      inputs.push({ source: "=null", target: "waitSkipped" });
      break;
    }
    case "human":
      inputs.push({ source: cfg("escalationSlaTimeout"), target: "escalationSlaTimeout" });
      inputs.push({ source: cfg("escalationAssignee"), target: "escalationAssignee" });
      // Seed the authored instruction + node identity + emit context so the generic human form renders
      // "now do X", names the parked node, and labels/hides its emit field (issue #499). `emits` is the
      // single source of truth; the emit label/mode are derived from it in FEEL here (no duplicate seed).
      inputs.push({ source: cfg("prompt"), target: "prompt" });
      inputs.push({ source: cfg("nodeId"), target: "nodeId" });
      inputs.push({ source: `=if count(${cfg("emits").slice(1)}) = 0 then "none" else "typed"`, target: "emitMode" });
      inputs.push({
        source: `=string join(for _e in ${cfg("emits").slice(1)} return _e.name + " (" + _e.type + ")", ", ")`,
        target: "emitLabel",
      });
      break;
    case "connector":
      inputs.push({ source: cfg("target"), target: "target" });
      inputs.push({ source: cfg("dedupeKey"), target: "dedupeKey" });
      inputs.push({ source: cfg("payload"), target: "payload" });
      // Issue #1813 (PR #1907 review): an authored connector runs INLINE, so the worker resolves its run by
      // its own process key. Shadow any inherited `deliveryRunKey` (an upstream agent emit) with a local
      // null so it can never select another run; only the converge-cell enrollment binds a real key.
      inputs.push({ source: "=null", target: "deliveryRunKey" });
      // Issue #1372: the feeding hold-to-end steps' locks this connector hands off to its enrolled PR.
      inputs.push({ source: guarded(`nodeInputs.${el}.handoffLocks`), target: "handoffLocks" });
      inputs.push({ source: timeoutSource(), target: "nodeTimeout" });
      break;
    default:
      return assertNever(node, "ioMappingLines");
  }

  // Node-local result scope (see AGENT_RESULT_LOCAL_VARS / ESCALATION_LOCAL_VARS): declare the variables a
  // job completion / escalation completion writes as `null` on THIS subProcess, so Nano's nearest-scope
  // propagation lands them here instead of the shared root. BOTH service-node kinds (agent AND connector)
  // also localise each declared emit's source variable (an agent/connector fact's source is the fact's
  // own name — see factSourceVar), so a sibling's same-named emit can never satisfy this node's contract
  // gate or publish through this node's `<el>_<fact>` output. A connector ALSO returns fixed result
  // metadata (`connectorOutcome`/`connectorDedupeKey`/`connectorDetail`); without localising those too,
  // parallel connectors overwrite each other's root-scoped result (Copilot review #863, thread
  // r4180856788) exactly as parallel agents once overwrote one shared root status/pr.
  // A `DeliveryNodeConnector` permits `emits` too, so WITHOUT this a timed-out connector could publish a
  // parallel sibling connector's root-scoped result through its own output mapping (Copilot review #863,
  // thread r4179717614).
  // A `human` node has no worker result, but its user task captures the operator's answer into fixed,
  // non-node-unique scratch (`humanEmitValue`/`humanEmitArtifact`/`humanOutcome`/`humanNote`) by SELECTING
  // from fixed form controls (`value`/`resolvedArtifact`/`note`, plus a bespoke form's fact-named control).
  // Left at the shared ROOT these cross-publish between parallel human nodes: a human that completes while
  // a sibling times out WITHOUT producing a value would have the sibling read its root `humanEmitValue`
  // and publish it as the sibling's own `<el>_<fact>` — the complete-one/timeout-the-other leak (Copilot
  // review #863, thread r4199949849). So a human subProcess ALSO localises its scratch + form controls
  // (HUMAN_RESULT_LOCAL_VARS) and its explicit fact-named control (the declared emit's own name, read first
  // by a bespoke single-emit form), fail-closing a value-less timeout to its OWN null instead of a
  // sibling's.
  // A `wait` node likewise has no worker result, but its SLA-timeout escalation parks on the SAME generic
  // form, whose completion writes the escalation controls (ESCALATION_LOCAL_VARS = decision/value/
  // escalationNote). On the escalate path the interrupting boundary timer CANCELS the probeLoop before its
  // output mapping runs, so the `_lastAttempt` probe result and any value-resume materialise the emit
  // SOURCE (`detail`/`resolvedArtifact`/`mergedSha`/`prCount`/`releasedTag` — factSourceVar) with NOTHING declaring them
  // in the wait subProcess. Left at the shared ROOT those cross-publish between parallel timed-out waits:
  // a value-less completion on one wait reads a sibling's root `value`/emit and resumes from the sibling's
  // answer (Copilot review #863, thread r4200608648). So a wait subProcess ALSO localises its escalation
  // controls + each declared emit source. None of these is read by a wait gateway (the `ready?` splits read
  // only `ready`, which stays un-seeded), so the null-seed cannot shadow a gateway (the multi-instance
  // `=null`-shadow gotcha). A wait has no retry escape, so there is no retry-reset to clear them.
  if (node.kind === "agent" || node.kind === "connector" || node.kind === "human" || node.kind === "wait") {
    const locals = new Set<string>();
    if (node.kind === "human") {
      for (const v of HUMAN_RESULT_LOCAL_VARS) locals.add(v);
      // A bespoke single-emit human form captures the value under the FACT'S OWN NAME (humanBodyLines'
      // `selectExpr` reads `<factName>` before the canonical control), so that control must be node-local
      // too — otherwise a blank completion reads a sibling's root value. factSourceVar maps a human emit to
      // the fixed `humanEmitValue`/`humanEmitArtifact` (already in the set), so seed the fact name directly.
      for (const fact of normaliseEmits(node)) locals.add(fact.name);
    } else {
      // agent / connector / wait: the escalation user task completes with a form's controls, and each
      // declared emit's SOURCE var (factSourceVar) must fail-close to this node's own null.
      for (const v of ESCALATION_LOCAL_VARS) locals.add(v);
      if (node.kind === "agent") {
        for (const v of AGENT_RESULT_LOCAL_VARS) locals.add(v);
        // Issue #962: a policy-carrying agent (`converge`/`merge`) runs a lowered enrollment task
        // (the `pr.delivery-connector` worker) INSIDE its body, so the connector's fixed result
        // metadata must ALSO be node-local here — left undeclared, two parallel policy cells would
        // overwrite one shared root `connectorOutcome`/`connectorDedupeKey`/`connectorDetail`.
        if (agentEnrollmentTarget(node.agent) !== null) {
          for (const v of CONNECTOR_RESULT_LOCAL_VARS) locals.add(v);
        }
      } else if (node.kind === "connector") {
        for (const v of CONNECTOR_RESULT_LOCAL_VARS) locals.add(v);
      } else {
        // `wait`: its SLA-timeout escalation renders the GENERIC human form (`delivery-human-generic`),
        // whose controls are `value` + `note` — NOT the retry-capable `ESCALATION_FORM`'s
        // `decision`/`value`/`escalationNote` (a wait has no retryElement, so `escalationTaskLines` picks
        // the generic form). `value` is already in ESCALATION_LOCAL_VARS, but the generic form's `note`
        // control is NOT — so completing a timed-out wait with an operator note would propagate `note` to
        // the shared ROOT, letting parallel waits overwrite one another's note and exposing a
        // wait-specific note to later jobs (Copilot review #863, thread r4200916073). Seed it node-local.
        locals.add("note");
      }
      // (a `wait` has no self-reported worker result metadata — only its escalation controls + emit sources)
      for (const fact of normaliseEmits(node)) locals.add(factSourceVar(node.kind, fact));
    }
    const taken = new Set(inputs.map((i) => i.target));
    for (const v of locals) {
      if (!taken.has(v)) inputs.push({ source: "=null", target: v });
    }
  }

  // Late-binding: a deterministic FEEL list literal of the upstream producers' emitted facts, keyed
  // exactly as the edge references them (`<producerNode>.<fact>`), read from the flat parent variable
  // each producer publishes. Guarded so an as-yet-unobserved fact threads as null, not a FEEL error.
  if (boundInputs.length > 0) {
    const entries = boundInputs.map((b) => {
      const varName = `${b.producerElement}_${b.fact}`;
      const fact = `{from: ${feelStr(b.fromNode)}, name: ${feelStr(b.fact)}, value: if (is defined(${varName})) then ${varName} else null}`;
      // Issue #1028: an agent producer that SKIPPED marks its fact `skipped: true` (the key is present
      // only then, so a non-skipped fact keeps the plain `{from,name,value}` shape).
      return b.producerCanSkip ? `(if ${producerSkippedFeel(b)} then context put(${fact}, "skipped", true) else ${fact})` : fact;
    });
    inputs.push({ source: `=[${entries.join(", ")}]`, target: "boundFacts" });
  }

  // Outputs: publish each declared emit into `<element>_<fact>` for a downstream consumer to bind.
  // A `human` node's non-artifact emits ALL share the one captured `humanEmitValue` (the generic/publish
  // forms have a single value field — see humanBodyLines). Publishing that one value into SEVERAL
  // distinct facts would corrupt them (PR #863 Copilot Low, thread r4182488264). validateDeliveryGraph
  // now REJECTS every ≥2-emit human node (`human-unroutable-emits`, threads
  // deliveryGraphCompiler.ts:1859 / :1927) — no static form can capture several emits (an explicit
  // `human.formKey` is no exception: this ioMapping reads only the fixed value/resolvedArtifact/note
  // controls, never a bespoke form's per-fact fields), so that whole class is refused at authoring time
  // rather than silently publishing null. This discard stays as residual defence for a ≥2-emit node that
  // somehow reaches compile despite the validator: only a SINGLE non-artifact human emit is sourced from
  // `humanEmitValue`; with two or more, every non-artifact emit publishes null. Artifact emits are
  // unaffected (they read the distinct `humanEmitArtifact`).
  const humanNonArtifactEmits =
    node.kind === "human" ? normaliseEmits(node).filter((f) => f.type !== "artifact") : [];
  const humanValueEmit = humanNonArtifactEmits.length === 1 ? humanNonArtifactEmits[0] : undefined;
  for (const fact of normaliseEmits(node)) {
    const discardHumanValue =
      node.kind === "human" && fact.type !== "artifact" && humanValueEmit === undefined;
    // PR #1302 review: a wait satisfied as SKIPPED carries only a diagnostic `detail`, never a value, so
    // every emit of a skipped wait publishes null (a diagnostic string can never trigger downstream work).
    // The same null-on-skip rule covers a skipped CONNECTOR (PR #1302 review r4958029524): its no-op
    // returns a non-null `connectorOutcome`/`connectorDetail`, which a connector may legally emit — left
    // unmasked a downstream wait bound to it would probe the diagnostic instead of skipping. The metadata
    // itself stays node-local (CONNECTOR_RESULT_LOCAL_VARS) for progress. Issue #1335: a policy-carrying
    // agent (`converge`/`merge`) runs the same connector worker as its lowered enrollment, writing the
    // same node-local metadata, so an emit of that connector-owned metadata is masked on an enrollment
    // skip too — but ONLY that metadata (PR #1443 review): the agent's own routing/data facts (e.g. a
    // populated `approved`) must survive, or a no-default split would be left with no matching branch.
    const source = discardHumanValue
      ? "=null"
      : node.kind === "wait"
        ? `=if ${WAIT_SKIPPED_FEEL} then null else ${guarded(factSourceVar(node.kind, fact)).slice(1)}`
        : node.kind === "connector" || (node.kind === "agent" &&
            agentEnrollmentTarget(node.agent) !== null &&
            CONNECTOR_RESULT_LOCAL_VARS.some((v) => v === fact.name))
          ? `=if ${CONNECTOR_SKIPPED_FEEL} then null else ${guarded(factSourceVar(node.kind, fact)).slice(1)}`
          : guarded(factSourceVar(node.kind, fact));
    outputs.push({ source, target: `${el}_${fact.name}` });
  }

  // Stage 0 transcript correlation (#543): propagate the completing worker's `transcriptUrl` (built
  // from the seeded base + its jobKey) up to the process-instance scope, where Nano Explorer's
  // variables panel renders it as the link from this run to the agent's transcript. Guarded so a job
  // completed without it (an older fleet worker) threads null instead of raising a FEEL error.
  if (node.kind === "agent") {
    outputs.push({ source: guarded(TRANSCRIPT_URL_VAR), target: TRANSCRIPT_URL_VAR });
    // Issue #1028: publish the agent's self-reported status so a consumer bound to its facts can tell a
    // SKIPPED producer (nothing to do, no PR) from an unbound fact and complete as a no-op.
    outputs.push({ source: guarded("status"), target: agentStatusVar(el) });
  } else if (node.kind === "wait") {
    // Issue #1028: a wait satisfied as SKIPPED (its target's producer skipped) publishes the skip marker
    // too, so a node bound to the wait's emitted facts (e.g. `closingPr`) completes as a no-op instead
    // of incident-ing on a null PR or polling a null target until timeout.
    outputs.push({
      source: `=if ${WAIT_SKIPPED_FEEL} then true else null`,
      target: nodeSkippedVar(el),
    });
  } else if (node.kind === "connector") {
    outputs.push({
      source: `=if ${CONNECTOR_SKIPPED_FEEL} then true else null`,
      target: nodeSkippedVar(el),
    });
  }

  // Issue #1951: a dotted `io.nanobpm.agentTask.*` ioMapping target builds a NESTED object the flat-key
  // harness never reads — refuse it at emission so no compiled graph can carry one.
  for (const m of [...inputs, ...outputs]) assertNotDottedAgentTaskTarget(m.target);
  const lines: string[] = ["        <zeebe:ioMapping>"];
  for (const i of inputs) lines.push(`          <zeebe:input ${attr("source", i.source)} target="${i.target}" />`);
  for (const o of outputs) lines.push(`          <zeebe:output ${attr("source", o.source)} target="${o.target}" />`);
  lines.push("        </zeebe:ioMapping>");
  return lines;
}

/** The inner flow of a node's subProcess (6-space indented). `agent`/`connector` delegate to a job
 * worker; `wait` polls the ReadinessProbe gate (blocking until its target is observed ready — polling
 * its OWN target is what makes an unrelated upstream event unable to falsely resolve it); `human` is
 * the S3 scheduled user-task + generic form + SLA. Each is a single-entry / single-exit subgraph with
 * a bounded timeout that escalates onto a human-completable user task (or, for `human`, records an
 * escalated outcome). */
function innerBodyLines(w: NodeWiring, requiredEmits: ReadonlySet<string>, displayName: string): string[] {
  const el = w.element;
  const node = w.node;
  switch (node.kind) {
    case "agent": {
      // Issue #731: an `agent` node gates its own completion on a producer contract — a terminal-success
      // self-reported `status` AND a non-null value for every declared emit a downstream consumer binds
      // as a required data dependency. A broken producer (returns `in_progress`, or omits a required
      // emit) escalates AT this node instead of threading an incomplete result onward.
      const nodeEmits = normaliseEmits(node);
      // A routing-only guard fact (a `when` on an outgoing edge, never bound as data) stays optional for a
      // normal completion (#731), but on a split with NO default arm a SKIPPED agent that leaves it null
      // matches no arm and strands the run — so it is gated for the skip case (PR #1302 adversarial review).
      const contractGate = { requiredEmits: nodeEmits.filter((f) => requiredEmits.has(f.name) || w.guardFacts.has(f.name)), emits: nodeEmits, guardFacts: w.guardFacts, dataRequired: requiredEmits, skipExempt: w.skipExemptFacts };
      // The executable `<zeebe:taskDefinition type=…>` MUST carry the raw `jobType` verbatim for worker
      // routing (validateDeliveryGraph rejects a URL-shaped/credential-bearing jobType, so it can never
      // be a leak here), but the `descriptor` is embedded by `serviceBodyLines` into the operator-visible
      // timeout / producer-contract escalation FEEL `prompt` — so it takes the SAME display redaction
      // `nodeDisplay` applies, never the raw value (issue #778 review — thread deliveryGraphCompiler.ts:1606).
      return serviceBodyLines(el, node.id, attr("type", node.agent.jobType), [], redactConnectorValue(node.agent.jobType), contractGate, agentRepoSpecHeaderLines(node), displayName, "agent", nodeEmits, undefined, agentEnrollmentTarget(node.agent), w.opensPr);
    }
    case "connector": {
      // TRIM the target before building the escalation descriptor — `nodeDisplay` and the connector
      // worker both key on the trimmed value, so an untrimmed `" converge-merge "` would fork the
      // `semanticBpmn`/digest from the trimmed-equivalent graph that dispatches identically (issue #778
      // review — thread deliveryGraphCompiler.ts:1741).
      // A connector declares `emits` (its emit source is the fact's own name) but has NO
      // producer-contract gate, so pass them explicitly as `nodeEmits` — otherwise the timeout
      // escalation could not resume a connector's emit on Continue, nor clear it on Retry (#863).
      // The resume/validation path (Continue) uses only the REQUIRED emits a downstream node binds —
      // the facts a null (lost) result poisons (#872/#876) — while `nodeEmits` (all declared emits)
      // drive the Retry clear and the resume-valid flag's collision-avoidance targets.
      const connectorEmits = normaliseEmits(node);
      const connectorRequired = connectorEmits.filter((f) => requiredEmits.has(f.name));
      return serviceBodyLines(el, node.id, `type="${DELEGATE_TASK_TYPE.connector}"`, [], `connector → ${redactConnectorValue(node.connector.target.trim())}`, undefined, [], displayName, "connector", connectorEmits, connectorRequired);
    }
    case "wait":
      return waitBodyLines(el, node, displayName);
    case "human": {
      // Select the human node's form by DERIVING it from the canonical resolver (resolveHumanForm),
      // never hardcoding the generic form: a 0-emit node uses the acknowledgement form, a single-artifact
      // node uses the manual-publish form (which carries the `resolvedArtifact` control the generic form
      // lacks, so the artifact is actually captured instead of published null), and a single-value node
      // uses the generic typed-emit form. A ≥2-emit node resolves to the agent-router (formKey null) and
      // is REJECTED upstream by validateDeliveryGraph (`human-unroutable-emits` — a bespoke formKey is no
      // rescue for ≥2 emits, since one form value cannot satisfy several typed facts), so the
      // `?? GENERIC_HUMAN_FORM` fallback here is unreachable defensive cover (PR #863 threads
      // deliveryGraphCompiler.ts:1859 / :1927).
      // For a SINGLE emit the node MAY carry an EXPLICIT bespoke form whose field is named after the
      // emitted fact (the canonical binding contract `bindHumanEmits` reads the fact's own key first,
      // then the generic `value`/`resolvedArtifact` capture keys — deliveryHuman.ts) — so thread the one
      // emit through so the userTask ioMapping reads that fact-named field too. Without it a valid
      // `{ approval: "yes" }` custom form for an `approval` emit renders fine but publishes NULL (the
      // ioMapping only read the fixed `value`/`resolvedArtifact` controls) — PR #863 review, thread
      // deliveryGraphCompiler.ts:1929. SCOPE the fact-NAMED read to `source === "explicit"`: the built-in
      // generic/publish forms capture under the FIXED `value`/`resolvedArtifact` controls, and a fact
      // happening to be named after one of those built-in forms' OTHER fields (e.g. a single emit named
      // `note`) must not make the mapping read that unrelated field — only a bespoke form keys its control
      // on the fact.
      // TYPE COERCION is a WIDER contract than the fact-named read: the SAME class of bug (a captured
      // TEXT value published verbatim for a typed fact) also bites the GENERIC single-value form — a lone
      // `boolean`/`number` emit answered through the generic textfield would publish the string
      // `"true"`/`"1"` that a downstream guarded split (`= true`/`= 1`) never matches. So coerce by the
      // one declared emit's type for EVERY form source (explicit AND built-in), while preferring the
      // fact-named field ONLY for an explicit bespoke form (PR #863 thread r4189815989).
      const humanForm = resolveHumanForm(node);
      const singleEmit = humanForm.emits.length === 1 ? humanForm.emits[0] : undefined;
      const preferFactName = humanForm.source === "explicit";
      // A human node has no worker self-report to gate on, but its single emit CAN be a downstream-REQUIRED
      // fact — and invalid typed input coerces to null (fail-closed on the value, coerceFactValueFeel), so
      // WITHOUT a completion gate the node ends and the unconditional edge activates the consumer with a
      // null required fact (PR #863 review, thread r4198662345). Thread whether that single emit is
      // required so humanBodyLines grows a fail-closed completion gate over it (re-enter on an invalid
      // value) instead of publishing null onward.
      const requiredEmit = singleEmit !== undefined && requiredEmits.has(singleEmit.name);
      return humanBodyLines(el, displayName, humanForm.formKey ?? GENERIC_HUMAN_FORM, singleEmit, preferFactName, requiredEmit);
    }
    default:
      return assertNever(node, "innerBodyLines");
  }
}

/** Render the DECLARED per-node repository-spec marker task header (#739) for an `agent` node — a single
 * `<zeebe:taskHeaders>` block carrying {@link AGENT_REPO_SPEC_HEADER} with a compact JSON of the node's
 * `id` and its DECLARED `{ repository, baseBranch }` (each `null` when absent). It is emitted on EVERY
 * agent service task (even one with no declared repo → `{"repository":null,"baseBranch":null}`) so the
 * runner has a single, uniform anchor to replace with the effective envelope on every cell. The node
 * `id` is carried here (issue #776) so the runner can emit the deterministic per-node `feat/<node.id>`
 * `branch.create` on the injected envelope — the identity is not otherwise recoverable from the isolated
 * `<zeebe:taskHeaders>` block the runner rewrites. Digest-stable and env-free — only the node id and
 * declared values (pure graph content) appear here; the run-level fallback and the env-dependent
 * `cloneTimeoutMs` are injected by the runner POST-digest. The id + declared values pass the
 * `owner/repo` + node-id/branch-name allowlists (validator/OpenAPI), so the JSON carries no XML-hostile
 * chars. */
function agentRepoSpecHeaderLines(node: Extract<DeliveryNode, { kind: "agent" }>): string[] {
  const trimOrNull = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
  const spec = JSON.stringify({ nodeId: node.id, repository: trimOrNull(node.agent.repository), baseBranch: trimOrNull(node.agent.baseBranch) });
  return [
    "          <zeebe:taskHeaders>",
    `            <zeebe:header key="${AGENT_REPO_SPEC_HEADER}" ${attr("value", spec)} />`,
    "          </zeebe:taskHeaders>",
  ];
}

/** `agent`/`connector` body: `start → serviceTask → end`, with a bounded `=nodeTimeout` boundary that
 * exclusive split's SUCCESS flow: the completion proceeds onward only when the self-reported `status`
 * is a terminal success (or absent/null) AND every required-data-dependency emit is populated non-null.
 * Reads the job's returned variables from the subProcess scope (the emit source var for an agent fact
 * is the fact's own name — see {@link factSourceVar}). When it is false the split's DEFAULT flow routes
 * to the contract-escalation task instead. */
/** Issue #1029: the explicit task→node result outputs of an `agent` task (see the call site). Every
 * {@link AGENT_RESULT_LOCAL_VARS} name plus each declared emit SOURCE var is mapped out guarded (an
 * omitted field maps to null, never a FEEL error); `pr` is normalised from a GitHub PR URL to the
 * canonical `owner/repo#N` (mirroring `parsePr`'s URL grammar), a shorthand passes through verbatim.
 * `skip` excludes the node's own control var (grown collision-free, so never a result name). */
export function agentResultOutputLines(emitSources: readonly string[], skip: string): string[] {
  const names = [...new Set([...AGENT_RESULT_LOCAL_VARS, ...emitSources])].filter((n) => n !== skip);
  return names.map((n) => {
    const source = n === "pr" ? `=${AGENT_PR_NORMALISE_FEEL}` : `=if (is defined(${n})) then ${n} else null`;
    return `            <zeebe:output ${attr("source", source)} target="${n}" />`;
  });
}

/** FEEL normalising the agent's `pr` result: a `github.com/<owner>/<repo>/pull/<n>` URL (optional
 * scheme/`www.`, trailing path/query/fragment) becomes `<owner>/<repo>#<n>`; anything else verbatim. */
// Regex backslashes are DOUBLED: the FEEL lexer consumes one level of string escaping, so a single `\\.`
// would reach the regex as a wildcard `.` (accepting spoofed hosts like `githubXcom`). Case-insensitive like
// `parsePr` (`/i`) via explicit character classes on the literals (owner/repo case preserved), leading
// zeros stripped from the number (`Number(...)`), surrounding whitespace trimmed.
export const AGENT_PR_NORMALISE_FEEL =
  'if not(is defined(pr)) or pr = null then null else if not(pr instance of string) then pr else if matches(trim(pr), "^([Hh][Tt][Tt][Pp][Ss]?://)?([Ww][Ww][Ww]\\\\.)?[Gg][Ii][Tt][Hh][Uu][Bb]\\\\.[Cc][Oo][Mm]/([^/]+)/([^/]+)/[Pp][Uu][Ll][Ll]/0*([0-9]+)([/?#].*)?$") then replace(trim(pr), "^([Hh][Tt][Tt][Pp][Ss]?://)?([Ww][Ww][Ww]\\\\.)?[Gg][Ii][Tt][Hh][Uu][Bb]\\\\.[Cc][Oo][Mm]/([^/]+)/([^/]+)/[Pp][Uu][Ll][Ll]/0*([0-9]+)([/?#].*)?$", "$3/$4#$5") else pr';

function agentContractProceedCondition(
  requiredEmits: readonly DeliveryFact[],
  guardFacts: ReadonlySet<string> = new Set(),
  requiredNames: ReadonlySet<string> = new Set(requiredEmits.map((f) => f.name)),
  skipExempt: ReadonlySet<string> = new Set(),
  implicitPr = false,
  // Issue #1668 (PR #1792 review): evaluate the contract for a step that ENDS `skipped` without running
  // (an operator-cancelled issue claim) — its `status` is not yet in scope when this is evaluated, so the
  // skip is assumed rather than read. Same clauses, so the skip-safety rules cannot drift.
  assumeSkipped = false,
): string {
  const statusList = `[${AGENT_TERMINAL_SUCCESS_STATUSES.map((s) => feelStr(s)).join(", ")}]`;
  const statusOk = assumeSkipped ? "true" : `(not(is defined(status)) or status = null or list contains(${statusList}, status))`;
  // Issue #1028: a `skipped` producer found nothing to do, so it legitimately leaves its required emits
  // null — the consumers bound to them see the skip marker and complete as no-ops.
  const skipped = assumeSkipped ? "(true)" : `(is defined(status) and status = ${feelStr(AGENT_SKIPPED_STATUS)})`;
  // A required emit that ALSO drives this node's outgoing guards is never skip-exempt: a null routing
  // fact matches no exclusive-split arm and would strand the run at the gateway (PR #1302 review).
  const emitClauses = requiredEmits.map((f) => {
    const present = `(is defined(${f.name}) and ${f.name} != null)`;
    if (!guardFacts.has(f.name)) {
      // A required data emit is skip-exempt only when every consumer handles a skip (PR #1302 review):
      // a non-converge connector would otherwise dispatch with the null input.
      if (requiredNames.has(f.name) && !skipExempt.has(f.name)) return present;
      return `(${skipped} or ${present})`;
    }
    return requiredNames.has(f.name) ? present : `(not${skipped} or ${present})`;
  });
  // A converge/merge enrollment binds the node-local `pr` whether or not `pr` is a declared/required
  // emit, so it implicitly requires one (a skip is enrolled as a skipped fact instead).
  const prClause = implicitPr && !requiredEmits.some((f) => f.name === "pr") ? [`(${skipped} or (is defined(pr) and pr != null))`] : [];
  return `=${[statusOk, AGENT_GOAL_MET_CLAUSE, ...emitClauses, ...prClause].join(" and ")}`;
}

/** The adopt-guard clause of the producer gate (issue #1014). The idempotency preflight lets an agent
 * ADOPT an existing PR instead of opening a duplicate — but "a matching PR exists" is not "the goal is
 * met" (release run 60007 adopted a months-stale PR pinned to an old version, pushed nothing, and the
 * node completed anyway). So the gate fails — escalating AT the node — when the agent says the goal is
 * NOT met (`goalMet = false`), or when it adopted a PR (`adopted = true`) WITHOUT pushing
 * (`pushed` is not true — false, null, or omitted) and without affirming `goalMet = true`. Absent fields pass (a plain implementation
 * node is unaffected). Null-safe: every comparison is guarded so a missing var never errors the FEEL. */
/** Fail-closed stale-adoption predicate: an adoption must be backed by `pushed = true` OR
 * `goalMet = true`; an omitted/null `pushed` does NOT exempt it. Shared by the gate and the escalation
 * context line so the two cannot drift. */
export const AGENT_STALE_ADOPTION =
  "is defined(adopted) and adopted = true and not((is defined(pushed) and pushed = true) or (is defined(goalMet) and goalMet = true))";
export const AGENT_GOAL_MET_CLAUSE =
  `(not(is defined(goalMet) and goalMet = false) and not(${AGENT_STALE_ADOPTION}))`;

/** The read-only context line seeded onto an `agent` node's producer-contract escalation (issue #731),
 * so the human/agent unsticking it sees WHY it parked — the node, its job type, the actual reported
 * status, and, per required emit, whether it arrived. Turns the instance-10746 failure (a silent null
 * thread + two mis-attributed CONSUMER incidents) into one correctly-attributed PRODUCER escalation. */
function agentContractContextFeel(nodeId: string, descriptor: string, requiredEmits: readonly DeliveryFact[], nodeEmits: readonly DeliveryFact[]): string {
  const statuses = AGENT_TERMINAL_SUCCESS_STATUSES.join("/");
  const head = feelStr(
    `Node ${nodeId} (${descriptor}) completed but did not satisfy its producer contract — when a producer ` +
      `reports a status it must be a terminal-success status (${statuses}; an absent/null status is accepted), ` +
      `it must not report goalMet=false or adopt an existing PR unchanged without goalMet=true, ` +
      `and it must populate every emit a downstream node requires ` +
      "before its result routes onward. Reported status=",
  );
  let feel = `=${head} + (if (is defined(status) and status != null) then string(status) else "(none)") + "."`;
  feel += ` + (if is defined(goalMet) and goalMet = false then " The agent reported goalMet=false (the node's goal is NOT met)." else "")`;
  feel += ` + (if ${AGENT_STALE_ADOPTION} then " The agent adopted an existing PR without pushing and without confirming it meets the node's goal." else "")`;
  for (const f of requiredEmits) {
    const present = `(is defined(${f.name}) and ${f.name} != null)`;
    feel += ` + " Required emit '${f.name}': " + (if ${present} then "present" else "MISSING (null)") + "."`;
  }
  // The node's OWN agent report (node-local since the result vars are declared on the subProcess): what
  // the agent said it did / why it stopped, its question for the operator, and the transcript link — the
  // actionable content the bare status line above never carried (171774's three report-less escalations).
  const text = (v: string): string => `(is defined(${v}) and ${v} != null and string(${v}) != "")`;
  // Each fragment reads as its own sentence on the plain-text "Decision context" (terminal period added
  // unless the agent's text already ends in punctuation).
  const sentence = (v: string): string => `string(${v}) + (if matches(string(${v}), "[.!?]\\s*$") then "" else ".")`;
  feel += ` + (if ${text("summary")} then " Agent report: " + ${sentence("summary")} else " Agent report: (the agent returned no summary).")`;
  feel += ` + (if ${text("question")} and (not(${text("summary")}) or string(question) != string(summary)) then " Agent question: " + ${sentence("question")} else "")`;
  feel += ` + (if ${text("error")} then " Error: " + ${sentence("error")} else "")`;
  feel += ` + (if ${text("transcriptUrl")} then " Transcript: " + string(transcriptUrl) else "")`;
  feel += ` + ${feelStr(escalationResolutionHint(nodeEmits, requiredEmits, true))}`;
  return feel;
}

/** `agent`/`connector` body: `start → serviceTask → end`, with a bounded `=nodeTimeout` boundary that
 * escalates the stalled node onto a human-completable user task. `taskDefAttr` is the pre-rendered
 * `type="…"` attribute; `taskProps` are optional `<zeebe:property>` envelope lines; `descriptor`
 * names the stalled work (job type / connector target) for the escalation task's context line (#499).
 *
 * `contractGate` (agent only, issue #731) inserts a PRODUCER post-condition between the task and the
 * end: an exclusive split whose SUCCESS flow ({@link agentContractProceedCondition}) proceeds only on a
 * terminal-success `status` AND non-null required emits, and whose DEFAULT flow parks a broken producer
 * on a SECOND (contract) escalation task — distinct from the `__esc` timeout twin. That escalation is
 * RESUMABLE with the node's required emits (a human/agent supplies the missing fact, which the
 * subProcess output mapping then publishes as `<el>_<fact>`), mirroring the #514 Defect-B wait resume.
 * Omitted for a `connector` (no self-reported status contract), whose body stays `task → end`. */
/** The host worker that captures an agent's self-reported friction notes (issue #1101) — the SAME
 * task type implement-cell.bpmn's `capture-friction` step runs; compiled agent cells get one too (#1104). */
export const CAPTURE_FRICTION_JOB_TYPE = "pr.capture-friction";

/** The host job type that re-checks a WIP checkpoint before a resumed agent gets it (issue #2039). */
export const VERIFY_CHECKPOINT_JOB_TYPE = "pr.verify-checkpoint";

/** Issue #1201: the post-push PR create/adopt step lowered ahead of the producer gate of every agent
 * cell that must hand a PR onward (see {@link prReconcileLines}). */
export const PR_RECONCILE_JOB_TYPE = "pr.reconcile-delivery-pr";
/** The digest-stable placeholder the runner rewrites into the cell's EFFECTIVE repo/base/run-scoped
 * branch (`__prReconcile.<field>:<nodeId>`), mirroring the `__repoSpec` header marker. */
export const PR_RECONCILE_PLACEHOLDER = "__prReconcile";
export const PR_RECONCILE_FIELDS = ["repo", "base", "branch"] as const;

/** Whether an agent cell needs the post-push PR reconcile (issue #1201): it carries a converge/merge
 * enrollment (which binds the node-local `pr`) or a downstream consumer requires its `pr` emit. */
export function needsPrReconcile(requiredEmits: readonly DeliveryFact[], hasEnrollment: boolean): boolean {
  return hasEnrollment || requiredEmits.some((f) => f.name === "pr");
}

/** The `<el>_prr` service task (issue #1201): after the friction capture and BEFORE the producer gate,
 * a sandboxed agent that could not push (so returned `pr: null`) gets its supervisor-pushed branch's PR
 * adopted or opened, and the contract-met flag is RE-EVALUATED over the reconciled result — so a
 * delivered cell no longer escalates after a successful supervisor push. Reuses the implement-cell
 * reconcile's canonical pieces (app/deliveryPrReconcile.ts). */
function prReconcileLines(el: string, nodeId: string, incoming: string, outgoing: string, attemptTag: string, continuedVar?: string): string[] {
  const inputs = PR_RECONCILE_FIELDS.map((f) => {
    const target = `prReconcile${f[0].toUpperCase()}${f.slice(1)}`;
    return `            <zeebe:input ${attr("source", `="${PR_RECONCILE_PLACEHOLDER}.${f}:${nodeId}"`)} target="${target}" />`;
  });
  // NO output mappings: an output re-writes its target even when the value is unchanged, and an
  // equal-value write escapes the node-local seed toward the shared root (engine default-branch
  // propagation), breaking node isolation. The worker returns ONLY the result fields it changed
  // ({@link changedReconcileFields}), which propagate verbatim onto the node-local seeds; the producer
  // gate re-evaluates the contract over them (see the `_g0` condition).
  return [
    `      <bpmn:serviceTask id="${el}_prr" name="Create/adopt PR after supervisor push">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:taskDefinition type="${PR_RECONCILE_JOB_TYPE}" />`,
    "          <zeebe:ioMapping>",
    ...inputs,
    `            <zeebe:input ${attr("source", `=${feelStr(nodeId)}`)} target="prReconcileNode" />`,
    // Issue #1323: the CURRENT work attempt, so the worker reads that attempt's push envelope only.
    `            <zeebe:input ${attr("source", attemptTag)} target="prReconcileAttempt" />`,
    // An operator Continue re-entering the reconcile adopts an existing remote PR (issue #1201 review).
    ...(continuedVar !== undefined
      ? [`            <zeebe:input ${attr("source", `=is defined(${continuedVar}) and ${continuedVar} = true`)} target="prReconcileContinued" />`]
      : []),
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${incoming}</bpmn:incoming>`,
    `        <bpmn:outgoing>${outgoing}</bpmn:outgoing>`,
    "      </bpmn:serviceTask>",
  ];
}

function serviceBodyLines(
  el: string,
  nodeId: string,
  taskDefAttr: string,
  taskProps: readonly string[],
  descriptor: string,
  contractGate?: { requiredEmits: readonly DeliveryFact[]; emits: readonly DeliveryFact[]; guardFacts?: ReadonlySet<string>; dataRequired?: ReadonlySet<string>; skipExempt?: ReadonlySet<string> },
  taskHeaders: readonly string[] = [],
  taskName: string = nodeId,
  // The node's kind (`agent`/`connector`) and its OWN declared emits. A connector passes
  // `contractGate = undefined` (no self-reported status contract) yet still declares `emits`, so the
  // escalation resume / retry-clear below key off the node's OWN emits, not the agent-only gate — and
  // map them through `factSourceVar(kind, …)` (issue #863 review — thread "Connector emits are lost
  // during timeout escalation recovery").
  kind: "agent" | "connector" = "agent",
  nodeEmits: readonly DeliveryFact[] = contractGate?.emits ?? [],
  // The node's REQUIRED emits (the facts a downstream node binds as a data dependency). The #863 Retry
  // path clears ALL `nodeEmits`; the #876 Continue/resume path is gated through fail-closed validation
  // on exactly these REQUIRED emits — a null/invalid operator value re-parks instead of threading null
  // onto a consumed fact (issue #872). Defaults to the contract gate's required emits (an agent); a
  // connector passes its own required subset explicitly (it has no gate to derive from).
  resumeEmits: readonly DeliveryFact[] = contractGate?.requiredEmits ?? [],
  // The lowered converge-enrollment target for an `agent` node carrying the first-class
  // `converge`/`merge` completion policy (issue #962), derived ONCE at the call site via
  // {@link agentEnrollmentTarget}. `null`/absent (and every `connector` node) lowers nothing.
  enrollmentTarget: string | null = null,
  // An `agent` step that opens a new PR asks for a PR slot before its repo lock (issue #2052).
  opensPr = false,
): string[] {
  const esc = escalationTaskElement(el);
  const isAgent = contractGate !== undefined;
  // Gateway decisions are computed INSIDE the node's scope and published as a node-UNIQUE root boolean,
  // because Nano evaluates exclusive-gateway conditions against the ROOT variables only (not the
  // gateway's scope, as Zeebe does). The node's result vars are node-local (see ioMappingLines), so a
  // gateway reading `status`/`<emit>` directly would never see them; reading `<el>_contractMet` /
  // `<el>_retryRequested` works on either engine semantics and can never collide ACROSS nodes. The
  // source var ({@link factSourceVar}) of EVERY declared emit (required + non-required) is reserved so
  // BOTH the resume-valid flag (PR #876) AND these control vars are grown collision-free against all of
  // them — an emit whose source var equals the bare control name (e.g. an agent emit literally named
  // `<el>_contractMet`) would otherwise be null-seeded node-local and SHADOW the root control the outer
  // gateway reads, so the producer could never pass (issue #863 review, thread r4199435326).
  const reservedFlagTargets = nodeEmits.map((f) => factSourceVar(kind, f));
  const contractMetVar = nodeControlVar(el, "contractMet", reservedFlagTargets);
  const slaCheckpointVar = nodeControlVar(el, "slaCheckpoint", reservedFlagTargets);
  // Issue #1323: `<el>_slaArm` (the only way into `<el>_work`) increments this on every entry, so
  // `<el>_task#<n>` names one agent-task attempt, including one cancelled by the work SLA. The prefix is the
  // task's real element id: the bridge matches it against the run's owning element (issue #890).
  const workAttemptVar = nodeControlVar(el, "workAttempt", reservedFlagTargets);
  const attemptTag = `=${feelStr(`${el}_task#`)} + string(${workAttemptVar})`;
  const taskExt = [
    "        <bpmn:extensionElements>",
    `          <zeebe:taskDefinition ${taskDefAttr} />`,
    // Issue #884: an `agent` cell MUST carry the engine-native AgentTask marker
    // (`<zeebe:agentDefinition agentType="external"/>`, the `agentTask.agentDefinition` contract —
    // issue #745) INSIDE its extensionElements, as a sibling of the dispatch verb. Without it the
    // engine refuses to attach an AgentInstance to the element (`createAgentInstance failed — … has
    // no agentDefinition`), so every delivery-graph agent run persisted NO durable agentic
    // transcript (269 failed creates on a worker host). The hand-authored `senior:*` tasks all declare it
    // (guarded by `agent-marker.test.ts`); the compiler emits it on EVERY agent cell it generates —
    // the defect class is "every agent service task the app generates". A `connector` delegates to a
    // HOST worker (`pr.delivery-connector`), not an external agent, so it is NOT marked.
    ...(kind === "agent" ? ['          <zeebe:agentDefinition agentType="external" />'] : []),
    // Issue #884 (the "Decide" half — resolved Option (a), PR #886 review): an agent cell carries ONLY
    // the marker above and NO base-prompt `linkedResource`. The hand-authored process prompts
    // (`prompts/feature.md`, `prompts/review-round.md`, …) are PROCESS-specific contracts, not generic
    // cell contracts — they require process variables (`variables.task`/`variables.issue`) and a branch
    // (`feat/<task.id>`) the generic compiled cell never supplies (it seeds only
    // `{jobType, appendPrompt, timeout}` and the harness provisions `feat/<node.id>`, #776). Linking one
    // would hand every compiled cell instructions referencing missing inputs and a conflicting branch.
    // The cell is therefore deliberately prompt-LESS: the per-node `appendPrompt` FEEL (runner-seeded
    // from `node.agent.prompt` + the emit/producer contracts) is its sole steering channel, matching the
    // historically-intentional design (`deliveryRunner.ts` — "the delivery agent node carries no
    // base-prompt resource"). The marker alone is what fixes the #884 `createAgentInstance` failure.
    ...(taskProps.length > 0 ? ["          <zeebe:properties>", ...taskProps, "          </zeebe:properties>"] : []),
    ...taskHeaders,
    "          <zeebe:ioMapping>",
    // Issue #1029: an agent task's job RESULT must reach the node scope EXPLICITLY. Under Zeebe-parity
    // semantics a task that declares ANY output mapping (the contract gate below) keeps its job
    // variables TASK-LOCAL and propagates only the mapped outputs — so on the production engine the
    // agent's `pr` stayed on the task scope, the node-local `pr` the lowered enrollment binds stayed
    // null, and EVERY converge/merge enroll step incidented (graph ea02c3162926). Map every
    // node-local result var + declared emit source out of the task (guarded → null when omitted),
    // so the result reaches the node scope regardless of the engine's propagation default. `pr` is
    // normalised to `owner/repo#N` (a PR URL is accepted) — the ONE canonical form the fact carries.
    // Issue #891: a Retry after an expired budget resumes from the cancelled run's WIP checkpoint; a run
    // that reports a result clears it.
    ...(kind === "agent"
      ? [
        `            <zeebe:input ${attr("source", `=if (is defined(${slaCheckpointVar})) then ${slaCheckpointVar} else null`)} target="${AGENT_RESUME_CHECKPOINT_VAR}" />`,
        // Issue #1323: tag this attempt's task scope, so the `<el>_prr` reconcile (which carries the same
        // tag) reads exactly this attempt's supervisor push envelope (app/supervisorPushBridge.ts).
        `            <zeebe:input ${attr("source", attemptTag)} target="${PUSH_EVIDENCE_ATTEMPT_VAR}" />`,
        `            <zeebe:output source="=null" target="${slaCheckpointVar}" />`,
      ]
      : []),
    ...(kind === "agent" ? agentResultOutputLines(nodeEmits.map((f) => factSourceVar(kind, f)), contractMetVar) : []),
    ...(contractGate !== undefined
      ? [`            <zeebe:output ${attr("source", agentContractProceedCondition(contractGate.requiredEmits, contractGate.guardFacts, contractGate.dataRequired, contractGate.skipExempt, enrollmentTarget !== null))} target="${contractMetVar}" />`]
      : []),
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
  ];
  // The timeout escalation is resumable with the node's declared emits too: work finished out of band
  // (or a draft PR the stalled agent already opened) can be handed onward instead of threading null.
  // `nodeEmits` is the node's OWN declared emits (for an agent, the contract gate's emits; for a
  // connector, its own — a connector declares `emits` and its emit source is the fact's own name, so
  // keying off the absent agent-only gate would drop them and map no `value` on a Continue resume).
  const allEmits = nodeEmits;
  const contractEsc = contractEscalationTaskElement(el);
  const contractEmits = contractGate?.requiredEmits ?? [];
  // Issue #962: the lowered converge/merge enrollment (see {@link enrollmentLines}). Computed up front
  // because BOTH escalations' validated resumes route through it.
  const hasEnrollment = isAgent && enrollmentTarget !== null;
  const claimedTarget = opensPr ? `${el}_psNeed` : `${el}_lock`;
  // Issue #1348: an agent's "node end" is the repo-lock release gateway ({@link agentLockReleaseLines}).
  // Issue #1372 (PR #1788 review): a connector's escalation Continue/resume skips its worker, so it would
  // skip the hold-to-end hand-off too — route those paths through the connector's hand-off release.
  const nodeEnd = isAgent ? agentLockReleaseEntry(el) : connectorHandoffReleaseEntry(el);
  const enrollTarget = hasEnrollment ? `${el}_enroll` : nodeEnd;
  const timeoutResumable = resumeEmits.length > 0;
  const contractResumable = isAgent && contractEmits.length > 0;
  // Issue #1201 review: a converge/merge enrollment binds `pr` even when `pr` is no required emit, so a
  // contract-escalation Continue cannot supply it. Such a Continue must neither skip the enrollment nor
  // reach it with a null `pr`: it re-enters the post-push PR reconcile (re-resolving the PR from the
  // cell's branch) and the producer gate, which re-escalates when the PR still cannot be found.
  const contractRecheck = hasEnrollment && !contractEmits.some((f) => f.name === "pr");
  // A Continue on that escalation is the operator's explicit resolution of the STATUS/GOAL failure (SPEC
  // §13.3) — only the PR (and any required emit) is still re-checked. The contract escalation publishes
  // this node-unique flag (true on Continue, false on Retry; cleared by the retry reset), and the gate's
  // override disjunct honours it, so a `blocked`/`goalMet=false` result with a valid PR enrolls instead of
  // re-opening the same escalation on every Continue.
  const continuedVar = nodeControlVar(el, "contractContinued", reservedFlagTargets);
  const enrollment = hasEnrollment && enrollmentTarget !== null
    ? enrollmentLines(el, nodeId, enrollmentTarget, [
        `${el}_g0`,
        ...(timeoutResumable ? [`${esc}Vok`] : []),
        ...(contractResumable && !contractRecheck ? [`${contractEsc}Vok`] : []),
      ])
    : [];
  // Issue #1016: an AGENT node's timeout escalation fires only once the work SLA has elapsed since job
  // ACTIVATION ({@link agentSlaCheckLines}), and states the activation FACTS (`<el>_slaReason`) instead
  // of guessing that in-flight work "may already exist". A connector keeps the plain boundary wiring.
  const slaReasonVar = nodeControlVar(el, "slaReason", reservedFlagTargets);
  const slaExpiredVar = nodeControlVar(el, "slaExpired", reservedFlagTargets);
  const timeoutContext = isAgent
    ? `${escalationContextFeel(nodeId, descriptor, "nodeTimeout", ". ")} + (if (is defined(${slaExpiredVar}) and ${slaExpiredVar} = true and is defined(${slaReasonVar}) and ${slaReasonVar} != null) then string(${slaReasonVar}) + " " else "")`
    : escalationContextFeel(
        nodeId,
        descriptor,
        "nodeTimeout",
        "; in-flight work may already exist — check for a draft PR or partial state before retrying or reassigning.",
      );
  const timeoutEscalation = escalationTaskLines(
    esc,
    nodeId,
    [isAgent ? `${el}_s3` : `${el}_i2`, ...(hasEnrollment ? [`${el}_e2`] : [])],
    `${el}_i3`,
    `${timeoutContext} + ${feelStr(escalationResolutionHint(nodeEmits, resumeEmits, isAgent))}`,
    {
      // #863 Retry + #876 Continue/validate, nested: the timeout escalation routes through a retry gate
      // (`retryElement`) and, on Continue with a required emit, a fail-closed validation gate
      // (`validTarget`) that re-parks a null/invalid value instead of threading it downstream.
      // Issue #962: a validated timeout resume (the operator supplied the node's PR) routes through the
      // lowered enrollment too, so a policy-carrying node never completes without enrolling its PR.
      ...(resumeEmits.length > 0 ? { resume: { kind, emits: resumeEmits, declaredEmits: nodeEmits }, validTarget: enrollTarget } : {}),
      displayName: taskName,
      retryElement: el,
      endTarget: nodeEnd,
      reservedTargets: reservedFlagTargets,
    },
  );
  const taskLines = (incoming: readonly string[], outgoing: string, indent: string) => kind === "connector" ? connectorCellCallLines(el, taskName, nodeEmits, incoming, outgoing, indent) : [
    `${indent}<bpmn:serviceTask id="${el}_task" name="${escapeXml(taskName)}">`,
    ...taskExt.map((l) => indent.slice(6) + l),
    ...incoming.map((id) => `${indent}  <bpmn:incoming>${id}</bpmn:incoming>`),
    `${indent}  <bpmn:outgoing>${outgoing}</bpmn:outgoing>`,
    `${indent}</bpmn:serviceTask>`,
  ];
  // Issue #1016: an AGENT's work SLA must start on job ACTIVATION, not node entry, and must never
  // cancel a live job. The task therefore sits in an inner `<el>_work` subProcess whose
  // SERIAL `<slaCheckEvery>` (min(nodeTimeout, AGENT_SLA_CHECK_MAX_INTERVAL)) timer→check loop only CONSULTS the activation ledger
  // ({@link agentSlaCheckLines}); the job is cancelled solely when the ledger proves the work SLA has
  // elapsed since activation — the check sets `<el>_slaExpired`, and the INTERRUPTING conditional
  // boundary `<el>_slaBe` on `<el>_work` fires into the escalation. `<el>_slaArm` re-arms the flag to
  // `false` on every (re-)entry so a previous expiry can never re-fire on a Retry.
  // A connector keeps the plain interrupting node-entry boundary.
  const head = isAgent
    ? [
        `      <bpmn:startEvent id="${el}_start"><bpmn:outgoing>${el}_i0</bpmn:outgoing></bpmn:startEvent>`,
        `      <bpmn:intermediateThrowEvent id="${el}_slaArm" name="Arm work SLA">`,
        "        <bpmn:extensionElements>",
        "          <zeebe:ioMapping>",
        `            <zeebe:output source="=false" target="${slaExpiredVar}" />`,
        // Every path into work holds the lock, so a prior claim/lock-drain cancel is cleared HERE (PR #1981
        // review): a later Retry must not re-enter the lock wait for a step that already holds the repo.
        `            <zeebe:output source="=false" target="${nodeControlVar(el, "claimCancelled", reservedFlagTargets)}" />`,
        `            <zeebe:output ${attr("source", `=if (is defined(${workAttemptVar}) and ${workAttemptVar} != null) then ${workAttemptVar} + 1 else 1`)} target="${workAttemptVar}" />`,
        "          </zeebe:ioMapping>",
        "        </bpmn:extensionElements>",
        `        <bpmn:incoming>${el}_lk</bpmn:incoming>`,
        `        <bpmn:incoming>${el}_ldReGo</bpmn:incoming>`,
        `        <bpmn:incoming>${el}_rtSla</bpmn:incoming>`,
        `        <bpmn:outgoing>${el}_a0</bpmn:outgoing>`,
        "      </bpmn:intermediateThrowEvent>",
        flow(`${el}_a0`, `${el}_slaArm`, `${el}_work`),
        `      <bpmn:subProcess id="${el}_work" name="${escapeXml(taskName)} (work)">`,
        `        <bpmn:incoming>${el}_a0</bpmn:incoming>`,
        `        <bpmn:outgoing>${el}_i1</bpmn:outgoing>`,
        `        <bpmn:startEvent id="${el}_wstart"><bpmn:outgoing>${el}_wf</bpmn:outgoing></bpmn:startEvent>`,
        // The SLA check is a SERIAL loop (fork → timer → check → timer), not a cycle boundary, so at
        // most ONE `pr.agent-sla-check` job can ever be pending: a queued/incidented check holds the
        // loop's single token and no further timer is armed until it completes.
        `        <bpmn:parallelGateway id="${el}_wfork"><bpmn:incoming>${el}_wf</bpmn:incoming><bpmn:outgoing>${el}_w0</bpmn:outgoing><bpmn:outgoing>${el}_wl</bpmn:outgoing><bpmn:outgoing>${el}_wq</bpmn:outgoing></bpmn:parallelGateway>`,
        ...checkpointVerifyLines(el, slaCheckpointVar),
        ...taskLines([`${el}_cpNone`, `${el}_cpOk`], `${el}_w1`, "        "),
                // TERMINATE (scoped to `<el>_work`): the agent's completion must cancel any still-pending SLA
        // check (queued/incidented `pr.agent-sla-check` job), or its live token would keep `<el>_work`
        // open — blocking the contract gate and possibly escalating already-finished work.
        `        <bpmn:endEvent id="${el}_wend"><bpmn:incoming>${el}_w1</bpmn:incoming><bpmn:terminateEventDefinition id="${el}_wendTerm" /></bpmn:endEvent>`,
        ...agentSlaCheckLines(el, reservedFlagTargets),
        ...agentQueueWaitLines(el, nodeId, descriptor, taskName, reservedFlagTargets),
        `  ${flow(`${el}_wf`, `${el}_wstart`, `${el}_wfork`)}`,
        `  ${flow(`${el}_wl`, `${el}_wfork`, `${el}_slaCell`)}`,
        `  ${flow(`${el}_w0`, `${el}_wfork`, `${el}_cpGw`)}`,
        `  ${flow(`${el}_w1`, `${el}_task`, `${el}_wend`)}`,
        "      </bpmn:subProcess>",
        `      <bpmn:boundaryEvent id="${el}_slaBe" name="Work SLA elapsed" attachedToRef="${el}_work">`,
        `        <bpmn:outgoing>${el}_s3</bpmn:outgoing>`,
        `        <bpmn:conditionalEventDefinition id="${el}_slaCond"><bpmn:condition xsi:type="bpmn:tFormalExpression">=${slaExpiredVar} = true</bpmn:condition></bpmn:conditionalEventDefinition>`,
        "      </bpmn:boundaryEvent>",
        flow(`${el}_s3`, `${el}_slaBe`, esc),
        // Issue #1104: capture the agent's self-reported `friction` notes (issue #1101) AFTER `<el>_work`
        // has terminated — OUTSIDE the SLA-guarded scope, so an in-flight SLA check that already saw the
        // live job can never interrupt capture and route completed work to timeout escalation. Every
        // completion passes through here before the producer gate. `friction` is node-local
        // (AGENT_RESULT_LOCAL_VARS); the SAME host worker as implement-cell's capture step runs it
        // (`captureFrictionFromJob`, idempotent + best-effort — it never fails the node).
        `      <bpmn:serviceTask id="${el}_cf" name="Capture friction notes">`,
        `        <bpmn:extensionElements><zeebe:taskDefinition type="${CAPTURE_FRICTION_JOB_TYPE}" /></bpmn:extensionElements>`,
        `        <bpmn:incoming>${el}_i1</bpmn:incoming>`,
        `        <bpmn:outgoing>${el}_wc</bpmn:outgoing>`,
        "      </bpmn:serviceTask>",
        ...timeoutEscalation,
      ]
    : [
        `      <bpmn:startEvent id="${el}_start"><bpmn:outgoing>${el}_i0</bpmn:outgoing></bpmn:startEvent>`,
        ...taskLines([`${el}_i0`, `${el}_r1`], `${el}_i1`, "      "),
        `      <bpmn:boundaryEvent id="${el}_be" name="Node timed out" attachedToRef="${el}_task">`,
        `        <bpmn:outgoing>${el}_i2</bpmn:outgoing>`,
        `        <bpmn:timerEventDefinition id="${el}_ted"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">=nodeTimeout</bpmn:timeDuration></bpmn:timerEventDefinition>`,
        "      </bpmn:boundaryEvent>",
        ...timeoutEscalation,
      ];
  // #863 shared reset: both escalations' retry branches (`${esc}Rr` / `${contractEsc}Rr`) loop into ONE
  // reset-throw that clears the node-local scratch (including each escalation's resume-valid flag) then
  // re-enters the task. Per-escalation retry gates (built in `escalationTaskLines`) feed it, so a Continue
  // re-park knows WHICH escalation to return to while Retry is funnelled through this single reset.
  const resetFlagVars: string[] = [];
  if (timeoutResumable) resetFlagVars.push(escalationResumeFlagVar(esc, { kind, emits: resumeEmits }, reservedFlagTargets));
  if (contractResumable) resetFlagVars.push(escalationResumeFlagVar(contractEsc, { kind: "agent", emits: contractEmits }, reservedFlagTargets));
  if (contractRecheck) resetFlagVars.push(continuedVar);
  const retryIncoming = [`${esc}Rr`, ...(isAgent ? [`${contractEsc}Rr`] : [])];
  // PR #1792 review: an agent step's Retry routes through `<el>_rtGw` so a retry AFTER a claim cancel
  // re-enters the claim + repo-lock acquisition (it holds neither), while every other retry keeps the
  // lock it already holds and re-arms the work SLA directly.
  const retryTarget = isAgent ? `${el}_rtGw` : `${el}_task`;
  const reset = retryResetLines(el, kind, allEmits, resetFlagVars, retryIncoming, retryTarget);

  if (contractGate === undefined) {
    return [
      ...head,
      ...reset,
      ...connectorHandoffReleaseLines(el, [timeoutResumable ? `${esc}Vok` : `${esc}Rc`], `${el}_i1`),
      flow(`${el}_i0`, `${el}_start`, `${el}_task`),
      flow(`${el}_i1`, `${el}_task`, `${el}_end`),
      flow(`${el}_i2`, `${el}_be`, esc),
      flow(`${el}_i3`, esc, `${esc}Rg`),
    ];
  }

  // Producer-contract gate (issue #731): task → gate → (proceed | contract-escalation) → end. When the
  // contract escalation is RESUMABLE (it grew a validation gate), its return flow `${el}_g2` routes to
  // the GATE (not straight to the end), and the gate's valid branch flows to the end (PR #876 review).
  const emits = contractEmits;
  // Issue #1201: a PR-handing cell's reconcile writes back only CHANGED result fields (no outputs, so
  // nothing unchanged leaks to the shared root), so the gate re-evaluates the contract over the current
  // node-local result as well as honouring the task's flag. On every non-reconciled path the result is
  // exactly what the task's flag was computed over, so the disjunct changes nothing there.
  const reconcileProceed = needsPrReconcile(contractEmits, hasEnrollment)
    ? ` or (${agentContractProceedCondition(contractGate.requiredEmits, contractGate.guardFacts, contractGate.dataRequired, contractGate.skipExempt, enrollmentTarget !== null).replace(/^=/, "")})`
    : "";
  // Operator-Continue override (contractRecheck only): status/goal are resolved by the human, but the PR
  // and every required emit must still be present before the enrollment runs.
  const continueOverride = contractRecheck
    ? ` or (is defined(${continuedVar}) and ${continuedVar} = true and ${[
        "(is defined(pr) and pr != null)",
        ...contractEmits.map((f) => `(is defined(${f.name}) and ${f.name} != null)`),
      ].join(" and ")})`
    : "";
  const proceedCondition = escapeXmlText(`=${contractMetVar} = true${reconcileProceed}${continueOverride}`);
  // Issue #962: the first-class `converge`/`merge` completion policy (ADR 0006 §3) lowers to a REAL
  // enrollment INSIDE this agent node's body — after the producer contract is met, the node's opened
  // PR is enrolled into the shared convergence (+ merge) loop through the SAME `pr.delivery-connector`
  // worker an authored `connector[converge*]` node drives (no duplicated machinery). Without this the
  // flags validated but never acted — the PR was never enrolled and a downstream `wait[pr merged]`
  // polled out its full SLA (the production `staged-dfc122d107e9f86e` wedge). BOTH contract-met paths
  // route through it: the gate's success flow AND a contract-escalation resume that supplied the
  // missing `pr` out of band (the resume validation gate's valid branch targets the enrollment, so a
  // resumed producer's PR is enrolled exactly like a first-pass one).
  const contractEscalation = escalationTaskLines(
    contractEsc,
    nodeId,
    [`${el}_g1`],
    `${el}_g2`,
    agentContractContextFeel(nodeId, descriptor, emits, nodeEmits),
    // Resumable when the producer owes a required emit: a human/agent supplies the missing fact, which
    // the subProcess output ioMapping then publishes as `<el>_<fact>` (agent emit source = fact name),
    // so the downstream consumer late-binds a real value instead of the null that poisoned it (#731) —
    // VALIDATED by the post-escalation gate (`validTarget`) so an omitted/malformed value re-parks
    // instead of threading null downstream (PR #876 review), and routed through the retry gate
    // (`retryElement`) so Retry resets+reruns the node (#863). With a converge/merge policy the valid
    // branch targets the ENROLLMENT (not the bare end), so a resumed producer's PR is enrolled too.
    { ...(contractResumable ? { resume: { kind: "agent" as const, emits, declaredEmits: nodeEmits }, validTarget: contractRecheck ? `${el}_prg` : enrollTarget } : {}), ...(contractRecheck ? { continueTarget: `${el}_prg`, continueFlagVar: continuedVar } : {}), displayName: taskName, retryElement: el, endTarget: nodeEnd, reservedTargets: reservedFlagTargets },
  );
  // Issue #1201: a PR-handing cell reconciles its PR from the supervisor-pushed branch before the gate.
  const prReconcile = needsPrReconcile(contractEmits, hasEnrollment);
  // Only a cell that resolved a repository AND whose result did not already meet its contract enters the
  // reconcile: re-writing an unchanged result var would not be captured by the node-local seed and would
  // leak to the shared root (Zeebe mergeDocument), and a met contract has nothing to reconcile.
  const prReconcileWhen = `=${feelStr(`${PR_RECONCILE_PLACEHOLDER}.repo:${nodeId}`)} != "" and ${contractMetVar} != true`;
  const gateIn = prReconcile ? [`${el}_wr`, `${el}_wn`] : [`${el}_wc`];
  return [
    ...head,
    ...(prReconcile
      ? [
          `      <bpmn:exclusiveGateway id="${el}_prg" name="reconcile PR?" default="${el}_wn">`,
          `        <bpmn:incoming>${el}_wc</bpmn:incoming>`,
          ...(contractRecheck ? [`        <bpmn:incoming>${contractResumable ? `${contractEsc}Vok` : `${contractEsc}Rc`}</bpmn:incoming>`] : []),
          `        <bpmn:outgoing>${el}_wp</bpmn:outgoing>`,
          `        <bpmn:outgoing>${el}_wn</bpmn:outgoing>`,
          "      </bpmn:exclusiveGateway>",
          `      <bpmn:sequenceFlow id="${el}_wp" name="reconcile" sourceRef="${el}_prg" targetRef="${el}_prr"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${escapeXmlText(prReconcileWhen)}</bpmn:conditionExpression></bpmn:sequenceFlow>`,
          flow(`${el}_wn`, `${el}_prg`, `${el}_gate`),
          ...prReconcileLines(el, nodeId, `${el}_wp`, `${el}_wr`, attemptTag, contractRecheck ? continuedVar : undefined),
          flow(`${el}_wr`, `${el}_prr`, `${el}_gate`),
        ]
      : []),
    `      <bpmn:exclusiveGateway id="${el}_gate" name="producer contract met?" default="${el}_g1">`,
    ...gateIn.map((f) => `        <bpmn:incoming>${f}</bpmn:incoming>`),
    `        <bpmn:outgoing>${el}_g0</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_g1</bpmn:outgoing>`,
    `        <bpmn:incoming>${el}_clCt</bpmn:incoming>`,
    "      </bpmn:exclusiveGateway>",
    ...contractEscalation,
    ...reset,
    ...enrollment,
    // Issue #1348: every completion funnels through the repo-lock release before the node ends.
    ...agentLockReleaseLines(el, [
      hasEnrollment ? `${el}_e1` : `${el}_g0`,
      ...(hasEnrollment && timeoutResumable ? [] : [timeoutResumable ? `${esc}Vok` : `${esc}Rc`]),
      ...((hasEnrollment && contractResumable) || contractRecheck ? [] : [contractResumable ? `${contractEsc}Vok` : `${contractEsc}Rc`]),
    ]),
    ...agentClaimLines(el, claimedTarget, reservedFlagTargets, contractMetVar, agentContractProceedCondition(contractGate.requiredEmits, contractGate.guardFacts, contractGate.dataRequired, contractGate.skipExempt, enrollmentTarget !== null, true).replace(/^=/, "")),
    ...(opensPr ? agentPrSlotLines(el) : []),
    ...agentLockAcquireLines(el, opensPr ? [`${el}_psSkip`, `${el}_psDone`] : [`${el}_clSkip`, `${el}_clOk`], nodeId, reservedFlagTargets),
    flow(`${el}_i0`, `${el}_start`, `${el}_clNeed`),
    flow(`${el}_lk`, `${el}_lock`, `${el}_slaArm`),
    flow(`${el}_i1`, `${el}_work`, `${el}_cf`),
    flow(`${el}_wc`, `${el}_cf`, prReconcile ? `${el}_prg` : `${el}_gate`),
    `      <bpmn:sequenceFlow id="${el}_g0" name="contract met" sourceRef="${el}_gate" targetRef="${enrollTarget}"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${proceedCondition}</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    `      <bpmn:sequenceFlow id="${el}_g1" name="contract broken" sourceRef="${el}_gate" targetRef="${contractEsc}" />`,
    flow(`${el}_g2`, contractEsc, `${contractEsc}Rg`),
    ...(hasEnrollment ? [flow(`${el}_e1`, `${el}_enroll`, nodeEnd), flow(`${el}_e2`, `${el}_enrollBe`, esc)] : []),
    flow(`${el}_i3`, esc, `${esc}Rg`),
  ];
}

/** The callable process every claiming agent step runs (issue #1668) — the SAME claim + lock-warning
 * escalation (take over / wait / cancel) plan-fanout runs, so there is one claim implementation. */
export const ISSUE_CLAIM_GATE_PROCESS_ID = "issue-claim-gate";

/** The shared readiness probe cell (`resources/processes/wait-probe.bpmn`) a `wait` node calls for its
 * poll loop + bounded last attempt (issue #1812). */
export const WAIT_PROBE_PROCESS_ID = "wait-probe";

export { DELIVERY_HUMAN_PROCESS_ID };
/** The shared converge cell (`resources/processes/converge-cell.bpmn`) an agent node's converge/merge
 * enrollment calls (issue #1813). */
export const CONVERGE_CELL_PROCESS_ID = "converge-cell";
/** The shared connector cell (`resources/processes/delivery-connector.bpmn`) a `connector` node calls for
 * its dispatch and its hold-to-end hand-off release (issue #1815). */
export const DELIVERY_CONNECTOR_PROCESS_ID = "delivery-connector";

/** The shared work-SLA cell (`resources/processes/agent-work-sla.bpmn`) an `agent` node calls for its
 * activation-anchored SLA check loop (issue #1814). */
export const AGENT_WORK_SLA_PROCESS_ID = "agent-work-sla";

/** The callable gate of the per-repo limit on PRs in flight (issue #2052). */
export const PR_SLOT_GATE_PROCESS_ID = "pr-slot-gate";

/** FEEL: whether agent step `el` asks for a PR slot — it has a repository. The gate's start envelope is closed,
 * so the call can't carry the `nodeInputs` preflight; this condition asserts it instead. */
export function prSlotNeededFeel(el: string): string {
  return agentLockNeededFeel(el).replace("=if (", `=if (${nodeInputsAssertExpr(el)} and `);
}

/** Issue #2053: the gates below copy no parent scope, so the run's priority is mapped into them. */
const CALLED_GATE_PRIORITY_INPUT = `            <zeebe:input ${attr("source", "=if (is defined(priority)) then priority else null")} target="priority" />`;

/** Issue #2052: a PR-opening step asks for a PR slot after its claims and BEFORE its repo lock, so a held
 * step never blocks the repo. Its slot key is its lock key. */
function agentPrSlotLines(el: string): string[] {
  return [
    `      <bpmn:exclusiveGateway id="${el}_psNeed" name="PR limit gate?" default="${el}_psSkip">`,
    `        <bpmn:incoming>${el}_clSkip</bpmn:incoming>`,
    `        <bpmn:incoming>${el}_clOk</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_psAsk</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_psSkip</bpmn:outgoing>`,
    "      </bpmn:exclusiveGateway>",
    `      <bpmn:callActivity id="${el}_prSlot" name="Wait for a PR slot">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:calledElement processId="${PR_SLOT_GATE_PROCESS_ID}" propagateAllParentVariables="false" propagateAllChildVariables="false" />`,
    "          <zeebe:ioMapping>",
    `            <zeebe:input source="=nodeInputs.${el}.lock.repo" target="repo" />`,
    `            <zeebe:input source="=nodeInputs.${el}.lock.runKey" target="prSlotKey" />`,
    CALLED_GATE_PRIORITY_INPUT,
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_psAsk</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_psDone</bpmn:outgoing>`,
    "      </bpmn:callActivity>",
    `      <bpmn:sequenceFlow id="${el}_psAsk" name="ask" sourceRef="${el}_psNeed" targetRef="${el}_prSlot"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${escapeXmlText(prSlotNeededFeel(el))}</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    flow(`${el}_psSkip`, `${el}_psNeed`, `${el}_lock`),
    flow(`${el}_psDone`, `${el}_prSlot`, `${el}_lock`),
  ];
}

/** FEEL: whether agent step `el` claims an issue — its runner-seeded `nodeInputs.<el>.claim.targets` is a
 * non-empty list (the step's instruction closes at least one issue). Root-read like
 * {@link agentLockNeededFeel}. */
export function agentClaimNeededFeel(el: string): string {
  const claim = `nodeInputs.${el}.claim`;
  return `=if (is defined(${claim}) and ${claim} != null and is defined(${claim}.targets) and ${claim}.targets != null and count(${claim}.targets) > 0) then true else false`;
}

/** Issues #1668, #1795: the issue-assignment claims at an agent step's entry, BEFORE its repo lock and first
 * job. A step whose instruction closes issues calls {@link ISSUE_CLAIM_GATE_PROCESS_ID} ONCE PER CLOSING
 * TARGET (a parallel multi-instance call over `nodeInputs.<el>.claim.targets`): an unassigned issue is
 * assigned to us; one held only by other logins parks on its own lock-warning escalation. A `cancel`
 * answer on ANY target marks the step `skipped` (no lock, no agent job) and routes it through the SAME
 * producer-contract gate a skipped agent result takes (PR #1792 review): `skippedContract` is that gate's
 * condition evaluated under the skip, so a skip that would strand a routing split or null a fact a
 * consumer cannot skip parks on the contract escalation instead of ending the node. Every other outcome
 * continues to the lock. A SKIPPED step (claim cancel or lock-drain abandon) releases its own claims at once
 * (`<el>_clRel`, issue #2017); every other claim is released by the poller's run-ended reconcile (its run key
 * is the step's lock key). */
function agentClaimLines(el: string, claimedTarget: string, reservedTargets: readonly string[], contractMetVar: string, skippedContract: string): string[] {
  const cancelled = nodeControlVar(el, "claimCancelled", reservedTargets);
  const cancels = nodeControlVar(el, "claimCancels", reservedTargets);
  const item = nodeControlVar(el, "claimItem", reservedTargets);
  // PR #1844 review: the per-target outcome lands in a collision-free node control var, NEVER the gate's
  // bare `claimCancelled` — an agent may emit `claimCancelled`, and multi-instance outputs propagate to
  // the enclosing scope, so a bare name could be overwritten and select a branch without running the agent.
  const outcome = nodeControlVar(el, "claimOutcome", reservedTargets);
  const released = nodeControlVar(el, "claimReleased", reservedTargets);
  const releasable = `nodeInputs.${el}.claim.releasable`;
  const outcomeFeel = `=if (is defined(${outcome})) then ${outcome} = true else false`;
  const pick = (f: string): string => `=if (is defined(${item}.${f})) then ${item}.${f} else null`;
  const anyCancelled = `if (is defined(${cancels}) and ${cancels} != null) then list contains(${cancels}, true) else false`;
  return [
    `      <bpmn:exclusiveGateway id="${el}_clNeed" name="issue to claim?" default="${el}_clSkip">`,
    `        <bpmn:incoming>${el}_i0</bpmn:incoming>`,
    `        <bpmn:incoming>${el}_rtCl</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_clGo</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_clSkip</bpmn:outgoing>`,
    "      </bpmn:exclusiveGateway>",
    `      <bpmn:callActivity id="${el}_claim" name="Claim each closing issue (assign us)">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:calledElement processId="${ISSUE_CLAIM_GATE_PROCESS_ID}" propagateAllChildVariables="false" />`,
    "          <zeebe:ioMapping>",
    `            <zeebe:input ${attr("source", pick("repo"))} target="repo" />`,
    `            <zeebe:input ${attr("source", pick("issueNumber"))} target="issueNumber" />`,
    `            <zeebe:input ${attr("source", pick("issue"))} target="issue" />`,
    `            <zeebe:input ${attr("source", `=if (is defined(nodeInputs.${el}.claim.runKey)) then nodeInputs.${el}.claim.runKey else null`)} target="featureKey" />`,
    `            <zeebe:input ${attr("source", "=if (is defined(escalationAssignee)) then escalationAssignee else null")} target="escalationAssignee" />`,
    // PR #1844 review: each target starts un-owned — a caller-scope `issueClaimedByUs`/`claimTakeover`
    // (e.g. an epic's own claim) must not make a pre-existing assignment look acquired by this run, or
    // run-ended reconcile would remove it. Genuine retry ownership is recovered from the per-issue ledger.
    '            <zeebe:input source="=false" target="issueClaimedByUs" />',
    '            <zeebe:input source="=false" target="claimTakeover" />',
    // An explicit output keeps the called gate's own variables (`answer`, `resolution`, `claimTakeover`, …)
    // from propagating into the node scope; the per-target outcome is folded by the output collection.
    `            <zeebe:output ${attr("source", "=if (is defined(claimCancelled)) then claimCancelled = true else false")} target="${outcome}" />`,
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_clGo</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_clAggIn</bpmn:outgoing>`,
    "        <bpmn:multiInstanceLoopCharacteristics>",
    "          <bpmn:extensionElements>",
    `            <zeebe:loopCharacteristics ${attr("inputCollection", `=nodeInputs.${el}.claim.targets`)} inputElement="${item}" outputCollection="${cancels}" ${attr("outputElement", outcomeFeel)} />`,
    "          </bpmn:extensionElements>",
    // PR #1844 review: the FIRST cancelled target completes the multi-instance (Zeebe completionCondition,
    // evaluated per finished child), terminating the sibling gates and their open lock warnings, so a
    // cancel on one held target is never stalled behind another target's unanswered warning.
    `          <bpmn:completionCondition xsi:type="bpmn:tFormalExpression">${escapeXmlText(outcomeFeel)}</bpmn:completionCondition>`,
    "        </bpmn:multiInstanceLoopCharacteristics>",
    "      </bpmn:callActivity>",
    // Fold the per-target outcomes in the caller scope: ANY cancelled target cancels the step.
    `      <bpmn:intermediateThrowEvent id="${el}_clAgg" name="Any claim cancelled?">`,
    "        <bpmn:extensionElements>",
    "          <zeebe:ioMapping>",
    `            <zeebe:output ${attr("source", `=${anyCancelled}`)} target="${cancelled}" />`,
    `            <zeebe:output ${attr("source", `=if (${anyCancelled}) then "${AGENT_SKIPPED_STATUS}" else null`)} target="status" />`,
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_clAggIn</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_clDone</bpmn:outgoing>`,
    "      </bpmn:intermediateThrowEvent>",
    flow(`${el}_clAggIn`, `${el}_claim`, `${el}_clAgg`),
    `      <bpmn:exclusiveGateway id="${el}_clGw" name="claim cancelled?" default="${el}_clOk">`,
    `        <bpmn:incoming>${el}_clDone</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_clOk</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_clNo</bpmn:outgoing>`,
    "      </bpmn:exclusiveGateway>",
    `      <bpmn:sequenceFlow id="${el}_clGo" name="claim" sourceRef="${el}_clNeed" targetRef="${el}_claim"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${escapeXmlText(agentClaimNeededFeel(el))}</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    flow(`${el}_clSkip`, `${el}_clNeed`, claimedTarget),
    flow(`${el}_clDone`, `${el}_clAgg`, `${el}_clGw`),
    flow(`${el}_clOk`, `${el}_clGw`, claimedTarget),
    // Issue #2017: both skip paths hand back the claims the step added BEFORE the skip contract can park on a
    // human. The graph stays live while any sibling waits, so the run-ended reconcile would leave the issues
    // looking held to every other login. One `pr.issue-claim-release` per releasable target (an empty list
    // completes at once); ownership comes from the ledger alone (`issueClaimedByUs` is seeded false, never a
    // caller-scope value), so an assignment this step did not add stays. A failed removal is left
    // `release_pending` for the poller. A Retry re-enters the claim gate, which claims afresh.
    `      <bpmn:serviceTask id="${el}_clRel" name="Release the skipped step's issue claims">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:taskDefinition type="${ISSUE_CLAIM_RELEASE_JOB_TYPE}" />`,
    "          <zeebe:ioMapping>",
    `            <zeebe:input ${attr("source", pick("repo"))} target="repo" />`,
    `            <zeebe:input ${attr("source", pick("issueNumber"))} target="issueNumber" />`,
    `            <zeebe:input ${attr("source", `=if (is defined(nodeInputs.${el}.claim.runKey)) then nodeInputs.${el}.claim.runKey else null`)} target="featureKey" />`,
    '            <zeebe:input source="=false" target="issueClaimedByUs" />',
    // An explicit, node-unique output keeps the worker's bare `issueClaimedByUs` out of the node's facts.
    `            <zeebe:output ${attr("source", "=if (is defined(issueClaimedByUs)) then issueClaimedByUs = false else false")} target="${released}" />`,
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_clNo</bpmn:incoming>`,
    `        <bpmn:incoming>${el}_ldSkip</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_clRd</bpmn:outgoing>`,
    "        <bpmn:multiInstanceLoopCharacteristics>",
    "          <bpmn:extensionElements>",
    // Re-asserts `nodeInputs` (PR #2019 review): a lost config parks here instead of reading as "no claims".
    `            <zeebe:loopCharacteristics ${attr("inputCollection", `=if (${nodeInputsAssertExpr(el)} and is defined(${releasable}) and ${releasable} != null) then ${releasable} else []`)} inputElement="${item}" />`,
    "          </bpmn:extensionElements>",
    "        </bpmn:multiInstanceLoopCharacteristics>",
    "      </bpmn:serviceTask>",
    flow(`${el}_clRd`, `${el}_clRel`, `${el}_clSkipCt`),
    // The skip contract is evaluated HERE, in the caller node's scope after the call returns (PR #1792
    // review): an output mapping on the call activity would see the called gate's own variables (e.g. its
    // `claimTakeover`) shadowing the node's facts of the same name, so a null node fact could pass.
    `      <bpmn:intermediateThrowEvent id="${el}_clSkipCt" name="Evaluate skip contract">`,
    "        <bpmn:extensionElements>",
    "          <zeebe:ioMapping>",
    `            <zeebe:output ${attr("source", `=${skippedContract}`)} target="${contractMetVar}" />`,
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    // Issue #1362: a lock-drain abandon skips the step through the SAME release and skip-contract evaluation.
    `        <bpmn:incoming>${el}_clRd</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_clCt</bpmn:outgoing>`,
    "      </bpmn:intermediateThrowEvent>",
    flow(`${el}_clCt`, `${el}_clSkipCt`, `${el}_gate`),
    `      <bpmn:sequenceFlow id="${el}_clNo" name="cancelled" sourceRef="${el}_clGw" targetRef="${el}_clRel"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${cancelled} = true</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    // Retry routing (PR #1792 review): a Retry after a claim cancel holds neither the claim nor the repo
    // lock, so it re-enters the claim (whose outcome re-sets the cancel flag, then takes the lock); any
    // other Retry already holds the lock and re-arms the work SLA.
    `      <bpmn:exclusiveGateway id="${el}_rtGw" name="retry after claim cancel?" default="${el}_rtSla">`,
    `        <bpmn:incoming>${el}_r1</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_rtCl</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_rtSla</bpmn:outgoing>`,
    "      </bpmn:exclusiveGateway>",
    `      <bpmn:sequenceFlow id="${el}_rtCl" name="re-claim" sourceRef="${el}_rtGw" targetRef="${el}_clNeed"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=if (is defined(${cancelled}) and ${cancelled} = true) then true else false</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    flow(`${el}_rtSla`, `${el}_rtGw`, `${el}_slaArm`),
  ];
}

/** The id of the process-level `<bpmn:message>` every compiled agent step's lock wait references. */
export const DELIVERY_LOCK_GRANTED_MESSAGE_ID = "Message_lockGranted";
/** The lock workers the compiled scaffold drives — the SAME `lock.acquire`/`lock.release` feature.bpmn
 * runs (one canonical implementation, issue #1348). */
export const LOCK_ACQUIRE_JOB_TYPE = "lock.acquire";
export const LOCK_RELEASE_JOB_TYPE = "lock.release";
/** The canonical issue-claim release worker feature.bpmn and plan-fanout.bpmn run (issue #2017). */
export const ISSUE_CLAIM_RELEASE_JOB_TYPE = "pr.issue-claim-release";
/** PR #1788 review: the converge connector's enrollment-aware hand-off on its non-worker exits. */
export const CONNECTOR_HANDOFF_JOB_TYPE = "pr.delivery-connector-handoff";
/** How often a parked step re-checks the lock when its `lock-granted` publish was lost (feature.bpmn parity). */
const LOCK_RECHECK_EVERY = "PT1M";

/** FEEL: whether agent step `el` takes a repo lock — its runner-seeded `nodeInputs.<el>.lock.repo` is a
 * non-null repository. Read from the ROOT `nodeInputs` (Nano evaluates gateway conditions against root
 * variables), guarded so a hand-seeded instance without the field simply skips the lock. */
export function agentLockNeededFeel(el: string): string {
  const lock = `nodeInputs.${el}.lock`;
  return `=if (is defined(${lock}) and ${lock} != null and is defined(${lock}.repo) and ${lock}.repo != null) then true else false`;
}

/** FEEL: whether agent step `el` releases its repo lock at its OWN end — it holds one and was not
 * seeded `holdToEnd` (a step feeding a downstream converge connector keeps the hold until the graph's
 * terminal reconciliation, so the repo is never holder-less before the connector enrolls the PR). The gate
 * is reached after the agent's work, so it re-asserts `nodeInputs` (PR #2019 review): a config lost
 * meanwhile parks here on an incident instead of reading as "no lock held" and leaking the hold. */
export function agentLockReleaseFeel(el: string): string {
  const lock = `nodeInputs.${el}.lock`;
  return `=if (${nodeInputsAssertExpr(el)} and is defined(${lock}) and ${lock} != null and is defined(${lock}.repo) and ${lock}.repo != null) then (if (is defined(${lock}.holdToEnd) and ${lock}.holdToEnd = true) then false else true) else false`;
}

/** The node-local lock inputs (`featureKey`/`repo`/`lockMode`) the lock workers and the `lock-granted`
 * subscription read. `featureKey` is the lock workers' run-key field (feature.bpmn's contract); here
 * it carries the step's node-qualified key. Graph steps are always SHARED: a graph is never dispatched
 * exclusive, so steps of one graph can never block each other (issue #1348 decision). */
function agentLockInputLines(el: string, indent: string): string[] {
  const lock = `nodeInputs.${el}.lock`;
  return [
    // PR #2019 review (#866): every lock scope reads `nodeInputs.<el>.lock`, and a missing one reads as
    // "no lock needed" — an unlocked agent (acquire) or a leaked hold (release). The claim -> lock path
    // bypasses both the node-entry preflight and the Retry reset, so each lock scope re-asserts FIRST.
    `${indent}<zeebe:input ${attr("source", nodeInputsPreflightFeel(el))} target="${NODE_INPUTS_PREFLIGHT_VAR}" />`,
    `${indent}<zeebe:input ${attr("source", `=if (is defined(${lock}.runKey)) then ${lock}.runKey else null`)} target="featureKey" />`,
    `${indent}<zeebe:input ${attr("source", `=if (is defined(${lock}.repo)) then ${lock}.repo else null`)} target="repo" />`,
    `${indent}<zeebe:input ${attr("source", '="shared"')} target="lockMode" />`,
  ];
}

/** The element every agent end path flows into: the repo-lock release gateway (issue #1348). */
function agentLockReleaseEntry(el: string): string {
  return `${el}_unlockGw`;
}

/** Issue #1348: the repo-lock ACQUIRE at an agent step's entry — feature.bpmn's `lock-acquire` →
 * `gw-lock` → `gw-wait-lock` (message `lock-granted` racing a re-check timer) loop, generated per step
 * inside a `<el>_lock` subProcess that scopes the lock inputs. A step with no resolved repository
 * (`repoless`) skips straight through. Entered by `<el>_i0`, left by `<el>_lk` (to the work SLA arm),
 * so a Retry (which re-enters at `<el>_slaArm`) keeps the lock it already holds. */
function agentLockAcquireLines(el: string, entries: readonly string[], nodeId: string, reservedTargets: readonly string[]): string[] {
  const granted = nodeControlVar(el, "lockGranted", reservedTargets);
  const id = (s: string): string => `${el}_lock${s}`;
  return [
    `      <bpmn:subProcess id="${el}_lock" name="Acquire repo lock">`,
    ...entries.map((f) => `        <bpmn:incoming>${f}</bpmn:incoming>`),
    `        <bpmn:incoming>${el}_ldWait</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_lk</bpmn:outgoing>`,
    "        <bpmn:extensionElements>",
    "          <zeebe:ioMapping>",
    ...agentLockInputLines(el, "            "),
    // A subprocess-LOCAL `lockGranted`: the acquire worker's raw result (and the `lock-granted`
    // message payload) land here, never in an agent emit of the same name (PR #1363 review).
    '            <zeebe:input source="=null" target="lockGranted" />',
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:startEvent id="${id("Start")}"><bpmn:outgoing>${id("F0")}</bpmn:outgoing></bpmn:startEvent>`,
    `        <bpmn:exclusiveGateway id="${id("Need")}" name="repository to lock?" default="${id("Skip")}">`,
    `          <bpmn:incoming>${id("F0")}</bpmn:incoming>`,
    `          <bpmn:outgoing>${id("Go")}</bpmn:outgoing>`,
    `          <bpmn:outgoing>${id("Skip")}</bpmn:outgoing>`,
    "        </bpmn:exclusiveGateway>",
    `        <bpmn:serviceTask id="${id("Acquire")}" name="Acquire repo lock">`,
    "          <bpmn:extensionElements>",
    `            <zeebe:taskDefinition type="${LOCK_ACQUIRE_JOB_TYPE}" />`,
    "            <zeebe:ioMapping>",
    `              <zeebe:output source="=if (is defined(lockGranted)) then lockGranted = true else false" target="${granted}" />`,
    "            </zeebe:ioMapping>",
    "          </bpmn:extensionElements>",
    `          <bpmn:incoming>${id("Go")}</bpmn:incoming>`,
    `          <bpmn:incoming>${id("Signalled")}</bpmn:incoming>`,
    `          <bpmn:incoming>${id("Rechecked")}</bpmn:incoming>`,
    `          <bpmn:outgoing>${id("F1")}</bpmn:outgoing>`,
    "        </bpmn:serviceTask>",
    `        <bpmn:exclusiveGateway id="${id("Gw")}" name="lock granted?" default="${id("Wait")}">`,
    `          <bpmn:incoming>${id("F1")}</bpmn:incoming>`,
    `          <bpmn:outgoing>${id("Granted")}</bpmn:outgoing>`,
    `          <bpmn:outgoing>${id("Wait")}</bpmn:outgoing>`,
    "        </bpmn:exclusiveGateway>",
    `        <bpmn:eventBasedGateway id="${id("WaitGw")}" name="Waiting for the repo lock">`,
    `          <bpmn:incoming>${id("Wait")}</bpmn:incoming>`,
    `          <bpmn:outgoing>${id("ToMsg")}</bpmn:outgoing>`,
    `          <bpmn:outgoing>${id("ToTimer")}</bpmn:outgoing>`,
    "        </bpmn:eventBasedGateway>",
    `        <bpmn:intermediateCatchEvent id="${id("Msg")}" name="Lock granted">`,
    `          <bpmn:incoming>${id("ToMsg")}</bpmn:incoming>`,
    `          <bpmn:outgoing>${id("Signalled")}</bpmn:outgoing>`,
    `          <bpmn:messageEventDefinition id="${id("MsgDef")}" messageRef="${DELIVERY_LOCK_GRANTED_MESSAGE_ID}" />`,
    "        </bpmn:intermediateCatchEvent>",
    `        <bpmn:intermediateCatchEvent id="${id("Recheck")}" name="Re-check the lock">`,
    `          <bpmn:incoming>${id("ToTimer")}</bpmn:incoming>`,
    `          <bpmn:outgoing>${id("Rechecked")}</bpmn:outgoing>`,
    `          <bpmn:timerEventDefinition id="${id("Ted")}"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">${LOCK_RECHECK_EVERY}</bpmn:timeDuration></bpmn:timerEventDefinition>`,
    "        </bpmn:intermediateCatchEvent>",
    `        <bpmn:endEvent id="${id("End")}"><bpmn:incoming>${id("Granted")}</bpmn:incoming><bpmn:incoming>${id("Skip")}</bpmn:incoming></bpmn:endEvent>`,
    `  ${flow(id("F0"), id("Start"), id("Need"))}`,
    `        <bpmn:sequenceFlow id="${id("Go")}" name="lock" sourceRef="${id("Need")}" targetRef="${id("Acquire")}"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${escapeXmlText(agentLockNeededFeel(el))}</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    `        <bpmn:sequenceFlow id="${id("Skip")}" name="repoless" sourceRef="${id("Need")}" targetRef="${id("End")}" />`,
    `  ${flow(id("F1"), id("Acquire"), id("Gw"))}`,
    `        <bpmn:sequenceFlow id="${id("Granted")}" name="granted" sourceRef="${id("Gw")}" targetRef="${id("End")}"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${granted} = true</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    `        <bpmn:sequenceFlow id="${id("Wait")}" name="queued" sourceRef="${id("Gw")}" targetRef="${id("WaitGw")}" />`,
    `  ${flow(id("ToMsg"), id("WaitGw"), id("Msg"))}`,
    `  ${flow(id("ToTimer"), id("WaitGw"), id("Recheck"))}`,
    `  ${flow(id("Signalled"), id("Msg"), id("Acquire"))}`,
    `  ${flow(id("Rechecked"), id("Recheck"), id("Acquire"))}`,
    "      </bpmn:subProcess>",
    ...agentLockDrainLines(el, nodeId, reservedTargets),
  ];
}

/** The shared callable repo-lock drain escalation (`resources/processes/lock-drain-gate.bpmn`, issue #1362):
 * it parks on the SAME human-only `lock-drain-escalation` task feature.bpmn raises (issue #1318). */
export const LOCK_DRAIN_GATE_PROCESS_ID = "lock-drain-gate";

/** FEEL: the drain timeout bounding agent step `el`'s repo-lock wait — the runner-seeded (and
 * `isoDuration`-normalised) `nodeInputs.<el>.lock.drainTimeout`, else {@link LOCK_DRAIN_TIMEOUT} (the same
 * bound and fallback feature.bpmn's `be_lock_drain` uses). Read from the node's own lock config, never a
 * bare variable, so an agent emit named `lockDrainTimeout` cannot shadow it. */
export function agentLockDrainTimeoutFeel(el: string): string {
  const t = `nodeInputs.${el}.lock.drainTimeout`;
  return `=if (is defined(${t}) and ${t} != null) then ${t} else "${LOCK_DRAIN_TIMEOUT}"`;
}

/** Issue #1362: the drainTimeout escalation of an agent step's repo-lock wait. An interrupting timer
 * boundary on `<el>_lock` calls {@link LOCK_DRAIN_GATE_PROCESS_ID}; the step keeps its queue row while the
 * human decides. Keep waiting re-enters `<el>_lock` (re-arming the timer); abandon leaves the lock queue
 * and skips the step through the claim-cancel release and skip contract (`<el>_clRel`, `<el>_clSkipCt`), so a Retry re-enters the
 * claim + lock acquisition exactly like a Retry after a claim cancel. */
function agentLockDrainLines(el: string, nodeId: string, reservedTargets: readonly string[]): string[] {
  const abandoned = nodeControlVar(el, "lockDrainAbandoned", reservedTargets);
  const cancelled = nodeControlVar(el, "claimCancelled", reservedTargets);
  const grantedInWait = nodeControlVar(el, "lockDrainGranted", reservedTargets);
  return [
    `      <bpmn:boundaryEvent id="${el}_ldBe" name="Lock drain timeout" attachedToRef="${el}_lock">`,
    `        <bpmn:outgoing>${el}_ldTo</bpmn:outgoing>`,
    `        <bpmn:timerEventDefinition id="${el}_ldTed"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">${escapeXmlText(agentLockDrainTimeoutFeel(el))}</bpmn:timeDuration></bpmn:timerEventDefinition>`,
    "      </bpmn:boundaryEvent>",
    // A grant landing while the human decides must not leave a paused step HOLDING the repo (PR #1981
    // review): the gate races the step's `lock-granted` inside a wrapper scoped to its lock key
    // (`featureKey`; a boundary would correlate in the parent scope, where it is unset). A grant
    // terminates the gate and confirms ownership with an UNTIMED acquire (`<el>_ldReAcq`) before work:
    // re-entering the timed acquire could reopen an escalation for a step already holding the repo, and
    // trusting the message alone would start work on a stale grant.
    `      <bpmn:subProcess id="${el}_ldWrap" name="Lock wait escalated">`,
    "        <bpmn:extensionElements>",
    "          <zeebe:ioMapping>",
    // The preflight comes along (PR #2019 review): `nodeInputs` may have been lost during the lock wait, and
    // a null key copied here would survive restoring the root variables, so no grant could ever correlate.
    ...agentLockInputLines(el, "            ").filter((l) => l.includes(`target="${NODE_INPUTS_PREFLIGHT_VAR}"`) || l.includes('target="featureKey"')),
    // Wrapper-LOCAL, so the grant message's payload never lands in an agent emit of the same name.
    '            <zeebe:input source="=null" target="lockGranted" />',
    // The grant's payload (`lockGranted: true`) is lifted out as the node-unique flag the gateway reads;
    // the gate's answer path leaves it null, so a stale flag from an earlier escalation is overwritten.
    `            <zeebe:output ${attr("source", "=if (lockGranted = true) then true else false")} target="${grantedInWait}" />`,
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_ldTo</bpmn:incoming>`,
    `        <bpmn:incoming>${el}_ldReWait</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_ldDone</bpmn:outgoing>`,
    `        <bpmn:startEvent id="${el}_ldWs"><bpmn:outgoing>${el}_ldWf</bpmn:outgoing></bpmn:startEvent>`,
    `        <bpmn:parallelGateway id="${el}_ldFork"><bpmn:incoming>${el}_ldWf</bpmn:incoming><bpmn:outgoing>${el}_ldWi</bpmn:outgoing><bpmn:outgoing>${el}_ldWg</bpmn:outgoing><bpmn:outgoing>${el}_ldWp</bpmn:outgoing></bpmn:parallelGateway>`,
    `        <bpmn:intermediateCatchEvent id="${el}_ldGrant" name="Lock granted">`,
    "          <bpmn:extensionElements>",
    "            <zeebe:ioMapping>",
    // A grant is never an abandon: clear any stale flag from an earlier escalation of this step.
    `              <zeebe:output source="=false" target="${abandoned}" />`,
    "            </zeebe:ioMapping>",
    "          </bpmn:extensionElements>",
    `          <bpmn:incoming>${el}_ldWg</bpmn:incoming>`,
    `          <bpmn:outgoing>${el}_ldGo</bpmn:outgoing>`,
    `          <bpmn:messageEventDefinition id="${el}_ldGrantDef" messageRef="${DELIVERY_LOCK_GRANTED_MESSAGE_ID}" />`,
    "        </bpmn:intermediateCatchEvent>",
    `        <bpmn:endEvent id="${el}_ldGe" name="Granted"><bpmn:incoming>${el}_ldGo</bpmn:incoming><bpmn:terminateEventDefinition id="${el}_ldGeT" /></bpmn:endEvent>`,
    // A grant recorded in repo_locks whose `lock-granted` message is lost must still end the wait (PR #1981
    // closer look): re-check ownership every LOCK_RECHECK_EVERY with the untimed acquire, as `<el>_lock` does.
    `        <bpmn:intermediateCatchEvent id="${el}_ldPoll" name="Re-check the lock">`,
    `          <bpmn:incoming>${el}_ldWp</bpmn:incoming>`,
    `          <bpmn:incoming>${el}_ldPq</bpmn:incoming>`,
    `          <bpmn:outgoing>${el}_ldPa</bpmn:outgoing>`,
    `          <bpmn:timerEventDefinition id="${el}_ldPollT"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">${LOCK_RECHECK_EVERY}</bpmn:timeDuration></bpmn:timerEventDefinition>`,
    "        </bpmn:intermediateCatchEvent>",
    `        <bpmn:serviceTask id="${el}_ldPollAcq" name="Check the repo lock">`,
    "          <bpmn:extensionElements>",
    `            <zeebe:taskDefinition type="${LOCK_ACQUIRE_JOB_TYPE}" />`,
    "            <zeebe:ioMapping>",
    ...agentLockInputLines(el, "              "),
    '              <zeebe:output source="=if (is defined(lockGranted)) then lockGranted = true else false" target="lockGranted" />',
    "            </zeebe:ioMapping>",
    "          </bpmn:extensionElements>",
    `          <bpmn:incoming>${el}_ldPa</bpmn:incoming>`,
    `          <bpmn:outgoing>${el}_ldPr</bpmn:outgoing>`,
    "        </bpmn:serviceTask>",
    `        <bpmn:exclusiveGateway id="${el}_ldPollGw" name="lock granted?" default="${el}_ldPq">`,
    `          <bpmn:incoming>${el}_ldPr</bpmn:incoming>`,
    `          <bpmn:outgoing>${el}_ldPg</bpmn:outgoing>`,
    `          <bpmn:outgoing>${el}_ldPq</bpmn:outgoing>`,
    "        </bpmn:exclusiveGateway>",
    `        <bpmn:endEvent id="${el}_ldPe" name="Granted">`,
    "          <bpmn:extensionElements>",
    "            <zeebe:ioMapping>",
    `              <zeebe:output source="=false" target="${abandoned}" />`,
    "            </zeebe:ioMapping>",
    "          </bpmn:extensionElements>",
    `          <bpmn:incoming>${el}_ldPg</bpmn:incoming>`,
    `          <bpmn:terminateEventDefinition id="${el}_ldPeT" />`,
    "        </bpmn:endEvent>",
    `  ${flow(`${el}_ldWp`, `${el}_ldFork`, `${el}_ldPoll`)}`,
    `  ${flow(`${el}_ldPa`, `${el}_ldPoll`, `${el}_ldPollAcq`)}`,
    `  ${flow(`${el}_ldPr`, `${el}_ldPollAcq`, `${el}_ldPollGw`)}`,
    `        <bpmn:sequenceFlow id="${el}_ldPg" name="granted" sourceRef="${el}_ldPollGw" targetRef="${el}_ldPe"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=lockGranted = true</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    `        <bpmn:sequenceFlow id="${el}_ldPq" name="queued" sourceRef="${el}_ldPollGw" targetRef="${el}_ldPoll" />`,
    `      <bpmn:callActivity id="${el}_lockDrain" name="Repo lock wait timed out">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:calledElement processId="${LOCK_DRAIN_GATE_PROCESS_ID}" propagateAllParentVariables="false" propagateAllChildVariables="false" />`,
    "          <zeebe:ioMapping>",
    // The called gate's start envelope is featureKey/repo only: the enclosing wrapper already asserted nodeInputs.
    ...agentLockInputLines(el, "            ").filter((l) => !l.includes('target="lockMode"') && !l.includes(`target="${NODE_INPUTS_PREFLIGHT_VAR}"`)),
    `            <zeebe:input ${attr("source", `=${feelStr(el)}`)} target="nodeElement" />`,
    // The AUTHORED step id for the operator's question; `nodeElement` (`n0`, …) stays for progress attribution.
    `            <zeebe:input ${attr("source", `=${feelStr(nodeId)}`)} target="nodeId" />`,
    `            <zeebe:input ${attr("source", "=if (is defined(escalationAssignee)) then escalationAssignee else null")} target="escalationAssignee" />`,
    // The gate copies no parent scope (propagateAllParentVariables="false", PR #1981 review), so the
    // task's candidate group is mapped explicitly rather than inherited with the graph-wide `nodeInputs`.
    `            <zeebe:input ${attr("source", "=if (is defined(escalationCandidateGroup)) then escalationCandidateGroup else null")} target="escalationCandidateGroup" />`,
    CALLED_GATE_PRIORITY_INPUT,
    // An explicit output keeps the gate's form answers (`resolution`, `answer`) out of the node scope.
    `            <zeebe:output ${attr("source", "=if (is defined(lockDrainAbandoned)) then lockDrainAbandoned = true else false")} target="${abandoned}" />`,
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_ldWi</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_ldWo</bpmn:outgoing>`,
    "      </bpmn:callActivity>",
    `        <bpmn:endEvent id="${el}_ldWe" name="Answered"><bpmn:incoming>${el}_ldWo</bpmn:incoming><bpmn:terminateEventDefinition id="${el}_ldWeT" /></bpmn:endEvent>`,
    `  ${flow(`${el}_ldWf`, `${el}_ldWs`, `${el}_ldFork`)}`,
    `  ${flow(`${el}_ldWi`, `${el}_ldFork`, `${el}_lockDrain`)}`,
    `  ${flow(`${el}_ldWg`, `${el}_ldFork`, `${el}_ldGrant`)}`,
    `  ${flow(`${el}_ldGo`, `${el}_ldGrant`, `${el}_ldGe`)}`,
    `  ${flow(`${el}_ldWo`, `${el}_lockDrain`, `${el}_ldWe`)}`,
    "      </bpmn:subProcess>",
    `      <bpmn:exclusiveGateway id="${el}_ldGw" name="keep waiting?" default="${el}_ldWait">`,
    `        <bpmn:incoming>${el}_ldDone</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_ldWait</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_ldAb</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_ldGo2</bpmn:outgoing>`,
    "      </bpmn:exclusiveGateway>",
    `      <bpmn:serviceTask id="${el}_ldUnlock" name="Leave the repo lock queue">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:taskDefinition type="${LOCK_RELEASE_JOB_TYPE}" />`,
    "          <zeebe:ioMapping>",
    ...agentLockInputLines(el, "            "),
    // A fenced PARK, not a final release: a stale pre-abandon acquire cannot requeue the row, but a later
    // contract Retry (a newer acquire job) can, so a skipped step's Retry re-takes the lock.
    `            <zeebe:input source="=true" target="park" />`,
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_ldAb</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_ldRel</bpmn:outgoing>`,
    "      </bpmn:serviceTask>",
    `      <bpmn:intermediateThrowEvent id="${el}_ldMark" name="Mark the step skipped">`,
    "        <bpmn:extensionElements>",
    "          <zeebe:ioMapping>",
    `            <zeebe:output source="=true" target="${cancelled}" />`,
    `            <zeebe:output ${attr("source", `=${feelStr(AGENT_SKIPPED_STATUS)}`)} target="status" />`,
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_ldRel</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_ldSkip</bpmn:outgoing>`,
    "      </bpmn:intermediateThrowEvent>",
    flow(`${el}_ldTo`, `${el}_ldBe`, `${el}_ldWrap`),
    flow(`${el}_ldDone`, `${el}_ldWrap`, `${el}_ldGw`),
    `      <bpmn:sequenceFlow id="${el}_ldWait" name="keep waiting" sourceRef="${el}_ldGw" targetRef="${el}_lock" />`,
    `      <bpmn:sequenceFlow id="${el}_ldAb" name="abandon" sourceRef="${el}_ldGw" targetRef="${el}_ldUnlock"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${abandoned} = true</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    // PR #1981 review: a `lock-granted` can be STALE (published after the mutex is released, keyed by a
    // step key a Retry/relaunch reuses), so the grant only triggers a fresh, UNTIMED acquire (outside the
    // drain timer); the step starts work only when that acquire confirms it holds the lock, else it
    // re-opens the escalation.
    `      <bpmn:sequenceFlow id="${el}_ldGo2" name="granted" sourceRef="${el}_ldGw" targetRef="${el}_ldReAcq"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${grantedInWait} = true</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    `      <bpmn:serviceTask id="${el}_ldReAcq" name="Confirm the repo lock">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:taskDefinition type="${LOCK_ACQUIRE_JOB_TYPE}" />`,
    "          <zeebe:ioMapping>",
    ...agentLockInputLines(el, "            "),
    '            <zeebe:input source="=null" target="lockGranted" />',
    `            <zeebe:output source="=if (is defined(lockGranted)) then lockGranted = true else false" target="${grantedInWait}" />`,
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_ldGo2</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_ldRa</bpmn:outgoing>`,
    "      </bpmn:serviceTask>",
    `      <bpmn:exclusiveGateway id="${el}_ldReGw" name="lock held?" default="${el}_ldReWait">`,
    `        <bpmn:incoming>${el}_ldRa</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_ldReGo</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_ldReWait</bpmn:outgoing>`,
    "      </bpmn:exclusiveGateway>",
    flow(`${el}_ldRa`, `${el}_ldReAcq`, `${el}_ldReGw`),
    `      <bpmn:sequenceFlow id="${el}_ldReGo" name="held" sourceRef="${el}_ldReGw" targetRef="${el}_slaArm"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${grantedInWait} = true</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    // A stale grant re-opens the escalation at once (PR #1981 review): re-entering the timed `<el>_lock`
    // would hide Abandon behind a fresh drain timeout while another run still holds the repo.
    `      <bpmn:sequenceFlow id="${el}_ldReWait" name="stale grant" sourceRef="${el}_ldReGw" targetRef="${el}_ldWrap" />`,
    flow(`${el}_ldRel`, `${el}_ldUnlock`, `${el}_ldMark`),
    flow(`${el}_ldSkip`, `${el}_ldMark`, `${el}_clRel`),
  ];
}

/** Issue #1348: the repo-lock RELEASE every agent completion path (contract met / enrolled, and each
 * escalation's Continue) funnels through before `<el>_end`. A converge/merge step has ALREADY enrolled
 * its PR here, so the PR run takes over as the repo's in-flight holder (`implicitHolders`) with no gap.
 * Cancelling or terminating the graph releases the step's lock through the cancel door instead
 * (`releaseRepoLocksConfirmed` — the acquire binds the row to the graph's process instance key). */
function agentLockReleaseLines(el: string, incoming: readonly string[]): string[] {
  const gw = agentLockReleaseEntry(el);
  return [
    `      <bpmn:exclusiveGateway id="${gw}" name="repo lock held?" default="${el}_ulSkip">`,
    ...incoming.map((f) => `        <bpmn:incoming>${f}</bpmn:incoming>`),
    `        <bpmn:outgoing>${el}_ulGo</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_ulSkip</bpmn:outgoing>`,
    "      </bpmn:exclusiveGateway>",
    `      <bpmn:serviceTask id="${el}_unlock" name="Release repo lock">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:taskDefinition type="${LOCK_RELEASE_JOB_TYPE}" />`,
    "          <zeebe:ioMapping>",
    ...agentLockInputLines(el, "            "),
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_ulGo</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_ulDone</bpmn:outgoing>`,
    "      </bpmn:serviceTask>",
    `      <bpmn:endEvent id="${el}_end"><bpmn:incoming>${el}_ulDone</bpmn:incoming><bpmn:incoming>${el}_ulSkip</bpmn:incoming></bpmn:endEvent>`,
    `      <bpmn:sequenceFlow id="${el}_ulGo" name="release" sourceRef="${gw}" targetRef="${el}_unlock"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${escapeXmlText(agentLockReleaseFeel(el))}</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    `      <bpmn:sequenceFlow id="${el}_ulSkip" name="no lock" sourceRef="${gw}" targetRef="${el}_end" />`,
    flow(`${el}_ulDone`, `${el}_unlock`, `${el}_end`),
  ];
}

/** The element a connector's escalation Continue/resume flows into: its hand-off release gateway. */
function connectorHandoffReleaseEntry(el: string): string {
  return `${el}_hoGw`;
}

/** FEEL: whether connector `el` was seeded a hold-to-end step lock to hand off (issue #1372). Read after an
 * escalation wait, so it re-asserts `nodeInputs` like {@link agentLockReleaseFeel}. */
export function connectorHandoffReleaseFeel(el: string): string {
  const h = `nodeInputs.${el}.handoffLocks`;
  return `=if (${nodeInputsAssertExpr(el)} and is defined(${h}) and ${h} != null and count(${h}) > 0) then true else false`;
}

/** Issue #1372 (PR #1788 review): a converge connector hands its feeding step's hold-to-end lock to the
 * enrolled PR inside its worker. An operator Continue/resume of the connector's escalation bypasses the
 * worker, so without this the step's hold would survive to the graph's end and a queued exclusive would
 * block a same-repo step downstream of the connector forever. Every non-worker completion therefore runs
 * the connector's ONE canonical hand-off (`pr.delivery-connector-handoff` → `handOffLocks`, fenced on this
 * graph instance) before `<el>_end`: the connector may have timed out AFTER enrolling its PR, so a bare
 * release could let a queued exclusive in while that PR is live — the hold is transferred to the live PR
 * and released outright only when no live PR needs protection. The worker's own success path
 * (`successFlow`) already handed it off. The task reads the node subProcess's connector inputs
 * (`target`/`payload`/`boundFacts`/`handoffLocks`) from scope. */
function connectorHandoffReleaseLines(el: string, incoming: readonly string[], successFlow: string): string[] {
  const gw = connectorHandoffReleaseEntry(el);
  return [
    `      <bpmn:exclusiveGateway id="${gw}" name="hand-off lock held?" default="${el}_hoSkip">`,
    ...incoming.map((f) => `        <bpmn:incoming>${f}</bpmn:incoming>`),
    `        <bpmn:outgoing>${el}_hoGo</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_hoSkip</bpmn:outgoing>`,
    "      </bpmn:exclusiveGateway>",
    // Issue #1815: the hand-off runs the SAME shared `delivery-connector` cell as the dispatch, in its
    // `handoff` mode (the `${CONNECTOR_HANDOFF_JOB_TYPE}` worker), fenced on the calling graph instance.
    `      <bpmn:callActivity id="${el}_hoUnlock" name="Hand off repo lock">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:calledElement processId="${DELIVERY_CONNECTOR_PROCESS_ID}" propagateAllChildVariables="false" />`,
    "          <zeebe:ioMapping>",
    ...connectorCellInputLines(el, "handoff", "            "),
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_hoGo</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_hoDone</bpmn:outgoing>`,
    "      </bpmn:callActivity>",
    `      <bpmn:endEvent id="${el}_end"><bpmn:incoming>${successFlow}</bpmn:incoming><bpmn:incoming>${el}_hoDone</bpmn:incoming><bpmn:incoming>${el}_hoSkip</bpmn:incoming></bpmn:endEvent>`,
    `      <bpmn:sequenceFlow id="${el}_hoGo" name="release" sourceRef="${gw}" targetRef="${el}_hoUnlock"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${escapeXmlText(connectorHandoffReleaseFeel(el))}</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    `      <bpmn:sequenceFlow id="${el}_hoSkip" name="no hand-off" sourceRef="${gw}" targetRef="${el}_end" />`,
    flow(`${el}_hoDone`, `${el}_hoUnlock`, `${el}_end`),
  ];
}

/** The caller → `delivery-connector` cell inputs (issue #1815): the connector's own config (already
 * node-local on the subProcess) handed to the called instance explicitly, plus the caller identity.
 * `callerElement` is the node's `<el>_task` — the element an inline connector derived its dedupe key
 * from — so a cell dispatch keeps the SAME `<graphInstance>:<el>_task` ledger identity (the workers
 * resolve the graph instance as the child's parent); `nodeElement` attributes a child incident to the
 * node in graph progress. */
function connectorCellInputLines(el: string, mode: "dispatch" | "handoff", indent: string): string[] {
  const guardedVar = (v: string) => `=if (is defined(${v})) then ${v} else null`;
  const [modeVar, callerVar, nodeVar] = CONNECTOR_CELL_INPUT_VARS;
  return [
    `${indent}<zeebe:input ${attr("source", `=${feelStr(mode)}`)} target="${modeVar}" />`,
    `${indent}<zeebe:input ${attr("source", `=${feelStr(`${el}_task`)}`)} target="${callerVar}" />`,
    `${indent}<zeebe:input ${attr("source", `=${feelStr(el)}`)} target="${nodeVar}" />`,
    ...["target", "dedupeKey", "payload", "boundFacts", "handoffLocks", "deliveryRunKey"].map(
      (v) => `${indent}<zeebe:input ${attr("source", guardedVar(v))} target="${v}" />`,
    ),
  ];
}

/** A connector node's `<el>_task` (issue #1815): a `callActivity` into the shared
 * {@link DELIVERY_CONNECTOR_PROCESS_ID} cell's dispatch, in place of the formerly-inlined
 * `pr.delivery-connector` service task. The element id is unchanged, so the node's timeout boundary,
 * escalation identity and progress reads (`<el>_task` scope carries `target`/`payload`/`boundFacts`)
 * hold exactly as before. The `nodeInputs` preflight runs at the node subProcess's entry (#866). Only the dispatch's fixed result metadata and each declared emit's source
 * (a connector emit is the fact's own name) come back — guarded, so an omitted one threads null into
 * the node-local seed rather than a FEEL error. */
function connectorCellCallLines(
  el: string,
  taskName: string,
  nodeEmits: readonly DeliveryFact[],
  incoming: readonly string[],
  outgoing: string,
  indent: string,
): string[] {
  const outVars = [...new Set<string>([...CONNECTOR_RESULT_LOCAL_VARS, ...nodeEmits.map((f) => factSourceVar("connector", f))])];
  return [
    `${indent}<bpmn:callActivity id="${el}_task" name="${escapeXml(taskName)}">`,
    `${indent}  <bpmn:extensionElements>`,
    `${indent}    <zeebe:calledElement processId="${DELIVERY_CONNECTOR_PROCESS_ID}" propagateAllChildVariables="false" />`,
    `${indent}    <zeebe:ioMapping>`,
    ...connectorCellInputLines(el, "dispatch", `${indent}      `),
    ...outVars.map((v) => `${indent}      <zeebe:output ${attr("source", `=if (is defined(${v})) then ${v} else null`)} target="${v}" />`),
    `${indent}    </zeebe:ioMapping>`,
    `${indent}  </bpmn:extensionElements>`,
    ...incoming.map((id) => `${indent}  <bpmn:incoming>${id}</bpmn:incoming>`),
    `${indent}  <bpmn:outgoing>${outgoing}</bpmn:outgoing>`,
    `${indent}</bpmn:callActivity>`,
  ];
}

/** The agent-node work-SLA check (issue #1016), forked alongside the agent task inside `<el>_work`.
 * Issue #1814 (option b): the SERIAL `<slaCheckEvery>` (min(nodeTimeout, AGENT_SLA_CHECK_MAX_INTERVAL))
 * timer→`pr.agent-sla-check` loop is a `callActivity` into the shared {@link AGENT_WORK_SLA_PROCESS_ID}
 * cell, exactly as a `wait` node calls `wait-probe` (#1812). The agent task itself — its per-node job
 * type and repo-spec header — stays HERE, as do the queue-wait alert, the expiry boundary and every
 * escalation, so element-id-derived escalation identity and the progress/transcript reads of
 * `<el>_task` are unchanged. The check reads the durable activation ledger for the caller's `<el>_task`
 * (named to the cell as `nodeElement`; the worker resolves the caller as the child's parent instance):
 * while the job is still queued, its activation not yet observed, or its work budget not elapsed, the
 * cell loops — the LIVE job is never cancelled or re-queued. Once the budget has elapsed since
 * activation the cell returns `agentSlaExpired = true`, mapped onto `<el>_slaExpired`, which fires the
 * interrupting conditional boundary on `<el>_work` into the timeout escalation, whose context carries
 * `<el>_slaReason`. The agent's completion (the scope's TERMINATE end) cancels the child. Outputs are
 * node-scoped (root-published, like `contractMet`) and grown collision-free against the node's emit
 * source vars. */
function agentSlaCheckLines(el: string, reservedTargets: readonly string[]): string[] {
  const expiredVar = nodeControlVar(el, "slaExpired", reservedTargets);
  const reasonVar = nodeControlVar(el, "slaReason", reservedTargets);
  const checkpointVar = nodeControlVar(el, "slaCheckpoint", reservedTargets);
  return [
    `        <bpmn:callActivity id="${el}_slaCell" name="Work SLA elapsed since activation?">`,
    "          <bpmn:extensionElements>",
    `            <zeebe:calledElement processId="${AGENT_WORK_SLA_PROCESS_ID}" propagateAllChildVariables="false" />`,
    "            <zeebe:ioMapping>",
    `              <zeebe:input ${attr("source", `=${feelStr(el)}`)} target="nodeElement" />`,
    '              <zeebe:input source="=jobType" target="jobType" />',
    '              <zeebe:input source="=nodeTimeout" target="nodeTimeout" />',
    '              <zeebe:input source="=slaCheckEvery" target="slaCheckEvery" />',
    `              <zeebe:output source="=if (is defined(agentSlaReason)) then agentSlaReason else null" target="${reasonVar}" />`,
    `              <zeebe:output source="=if (is defined(agentSlaCheckpoint)) then agentSlaCheckpoint else null" target="${checkpointVar}" />`,
    `              <zeebe:output source="=agentSlaExpired = true" target="${expiredVar}" />`,
    "            </zeebe:ioMapping>",
    "          </bpmn:extensionElements>",
    `          <bpmn:incoming>${el}_wl</bpmn:incoming>`,
    `          <bpmn:outgoing>${el}_s0</bpmn:outgoing>`,
    "        </bpmn:callActivity>",
    // The cell returns only on expiry; the boundary on `<el>_work` then interrupts the whole scope.
    `        <bpmn:endEvent id="${el}_slaEnd"><bpmn:incoming>${el}_s0</bpmn:incoming></bpmn:endEvent>`,
    `  ${flow(`${el}_s0`, `${el}_slaCell`, `${el}_slaEnd`)}`,
  ];
}

/** Issue #2039: before the agent task, a Retry that carries the cancelled run's WIP checkpoint re-checks
 * that the ref still exists and drops it if not, so the agent is never handed a dead ref. A run with no
 * checkpoint goes straight to the task. */
function checkpointVerifyLines(el: string, checkpointVar: string): string[] {
  return [
    `        <bpmn:exclusiveGateway id="${el}_cpGw" name="resuming from a checkpoint?" default="${el}_cpNone">`,
    `          <bpmn:incoming>${el}_w0</bpmn:incoming>`,
    `          <bpmn:outgoing>${el}_cpNone</bpmn:outgoing>`,
    `          <bpmn:outgoing>${el}_cpYes</bpmn:outgoing>`,
    "        </bpmn:exclusiveGateway>",
    `        <bpmn:serviceTask id="${el}_cpChk" name="Checkpoint still exists?">`,
    "          <bpmn:extensionElements>",
    `            <zeebe:taskDefinition type="${VERIFY_CHECKPOINT_JOB_TYPE}" />`,
    "            <zeebe:ioMapping>",
    `              <zeebe:input source="=${checkpointVar}" target="checkpoint" />`,
    `              <zeebe:input ${attr("source", `=${feelStr(`${el}_task`)}`)} target="watchedElement" />`,
    `              <zeebe:output source="=if (is defined(verifiedCheckpoint)) then verifiedCheckpoint else null" target="${checkpointVar}" />`,
    "            </zeebe:ioMapping>",
    "          </bpmn:extensionElements>",
    `          <bpmn:incoming>${el}_cpYes</bpmn:incoming>`,
    `          <bpmn:outgoing>${el}_cpOk</bpmn:outgoing>`,
    "        </bpmn:serviceTask>",
    `  ${flow(`${el}_cpNone`, `${el}_cpGw`, `${el}_task`)}`,
    `        <bpmn:sequenceFlow id="${el}_cpYes" name="yes" sourceRef="${el}_cpGw" targetRef="${el}_cpChk"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=is defined(${checkpointVar}) and ${checkpointVar} != null</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    `  ${flow(`${el}_cpOk`, `${el}_cpChk`, `${el}_task`)}`,
  ];
}

/** The agent-node QUEUE-WAIT / capacity alert (issue #1020): a third, NON-cancelling branch inside
 * `<el>_work`. A single `=queueWait` timer (the separate, longer threshold the runner seeds — see
 * `agentQueueWait`) runs `pr.agent-sla-check` in queue mode; when the watched job's current attempt is
 * still unclaimed it parks a capacity alert (`…__esc__queue`, generic acknowledge-only form) naming the job type,
 * the wait, and the observed worker capacity. The agent job is NEVER cancelled or re-queued — it keeps
 * its queue position — and the alert sits on a plain end, so the agent's completion (the scope's
 * TERMINATE end) or the work-SLA boundary withdraws an unanswered alert. One alert per attempt. */
function agentQueueWaitLines(el: string, nodeId: string, descriptor: string, taskName: string, reservedTargets: readonly string[]): string[] {
  const starvedVar = nodeControlVar(el, "queueStarved", reservedTargets);
  const reasonVar = nodeControlVar(el, "queueReason", reservedTargets);
  const alert = queueEscalationTaskElement(el);
  // An output-less userTask propagates EVERY completion variable (the generic form's `note`/`value`)
  // into the enclosing scope, where an acknowledgement could satisfy a missing required agent emit of
  // the same name (PR #1283 review). One explicit, node-unique output keeps the form answers task-local.
  const ackedVar = nodeControlVar(el, "queueAcked", reservedTargets);
  const context = `=${feelStr(`Node ${nodeId} (${descriptor}) is still waiting for a worker: `)} + (if (is defined(${reasonVar}) and ${reasonVar} != null) then string(${reasonVar}) else "")`;
  return [
    `        <bpmn:intermediateCatchEvent id="${el}_qt" name="Queue-wait threshold">`,
    `          <bpmn:incoming>${el}_wq</bpmn:incoming>`,
    `          <bpmn:outgoing>${el}_q0</bpmn:outgoing>`,
    `          <bpmn:timerEventDefinition id="${el}_qted"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">=queueWait</bpmn:timeDuration></bpmn:timerEventDefinition>`,
    "        </bpmn:intermediateCatchEvent>",
    `        <bpmn:serviceTask id="${el}_qChk" name="Still unclaimed by any worker?">`,
    "          <bpmn:extensionElements>",
    '            <zeebe:taskDefinition type="pr.agent-sla-check" />',
    "            <zeebe:ioMapping>",
    '              <zeebe:input source="=queueWait" target="queueCheck" />',
    `              <zeebe:output source="=agentQueueReason" target="${reasonVar}" />`,
    `              <zeebe:output source="=agentQueueStarved = true" target="${starvedVar}" />`,
    "            </zeebe:ioMapping>",
    "          </bpmn:extensionElements>",
    `          <bpmn:incoming>${el}_q0</bpmn:incoming>`,
    `          <bpmn:outgoing>${el}_q1</bpmn:outgoing>`,
    "        </bpmn:serviceTask>",
    `        <bpmn:exclusiveGateway id="${el}_qg" name="still queued?" default="${el}_q2">`,
    `          <bpmn:incoming>${el}_q1</bpmn:incoming>`,
    `          <bpmn:outgoing>${el}_q2</bpmn:outgoing>`,
    `          <bpmn:outgoing>${el}_q3</bpmn:outgoing>`,
    "        </bpmn:exclusiveGateway>",
    ...escalationTaskLines(alert, nodeId, [`${el}_q3`], `${el}_q4`, context, { displayName: `${taskName} — no worker capacity`, extraOutputs: [{ source: "=true", target: ackedVar }] }),
    `        <bpmn:endEvent id="${el}_qend"><bpmn:incoming>${el}_q2</bpmn:incoming><bpmn:incoming>${el}_q4</bpmn:incoming></bpmn:endEvent>`,
    `  ${flow(`${el}_wq`, `${el}_wfork`, `${el}_qt`)}`,
    `  ${flow(`${el}_q0`, `${el}_qt`, `${el}_qChk`)}`,
    `  ${flow(`${el}_q1`, `${el}_qChk`, `${el}_qg`)}`,
    `  ${flow(`${el}_q2`, `${el}_qg`, `${el}_qend`)}`,
    `        <bpmn:sequenceFlow id="${el}_q3" name="unclaimed" sourceRef="${el}_qg" targetRef="${alert}"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${starvedVar} = true</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    `  ${flow(`${el}_q4`, alert, `${el}_qend`)}`,
  ];
}

/** The lowered converge/merge ENROLLMENT for an `agent` node carrying the first-class completion
 * policy (issue #962, ADR 0006 §3): a `callActivity` into the shared `converge-cell` (#1813, running the `pr.delivery-connector` worker) seated between the
 * producer-contract gate's success flow and the node end, so a contract-met completion enrolls the
 * PR the agent opened into the shared convergence loop — `converge-merge` (unit-level land, driving
 * the merge loop too) when `merge` is set, else the review-only `converge`. Returns `[]` for a
 * policy-less node (byte-identical body to before #962).
 *
 * The task reuses the CANONICAL connector worker (no duplicated enrollment machinery): it reads the
 * SAME `target`/`dedupeKey`/`payload`/`boundFacts` variables an authored connector node seeds. The
 * runner seeds `nodeInputs.<el>.enrollment.{target,dedupeKey}` (derived from the ONE
 * {@link agentEnrollmentTarget} mapping) and the enrollment task binds them on its OWN ioMapping (never at subProcess scope, where an agent emit could clobber them); the
 * dedupe key is the run-unique `<runKey>:<el>:enrollment`, so a re-run of the same content-addressed
 * graph enrolls afresh while an at-least-once job redelivery collapses onto the one ledger row. The
 * enrollment runs INSIDE its OWN `=nodeTimeout` boundary routed onto the node's timeout escalation,
 * so a stalled enrollment escalates instead of wedging.
 *
 * `payload.pr` binds the node's OWN `pr` — the result field every implementer prompt's output
 * contract returns and the canonical `pr` emit share (both are the node-local `pr` variable; the
 * contract gate has already required it non-null when a downstream node binds a declared `pr` emit).
 * A `skipped`/`blocked` outcome leaves `pr` null, which the worker's `readConvergeInput` fails CLOSED
 * on (a skipped slice opens no PR, so there is nothing to enroll — the incident parks the node for an
 * operator rather than silently reporting success without enrolling). The `boundFacts` self-entry
 * (`<nodeId>.pr` → the node-local `pr`) mirrors the canonical authored shape's late-binding channel,
 * so the worker resolves the PR through the exact path an authored `connector[converge*]` uses. */
function enrollmentLines(el: string, nodeId: string, target: string, incoming: readonly string[]): string[] {
  const task = `${el}_enroll`;
  return [
    // Issue #1813: the enrollment is a `callActivity` into the shared `converge-cell`, whose
    // delivery-graph branch (taken when a `dedupeKey` is passed) runs the canonical connector worker.
    `      <bpmn:callActivity id="${task}" name="Enroll PR into convergence (${target})">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:calledElement processId="${CONVERGE_CELL_PROCESS_ID}" propagateAllChildVariables="false" />`,
    "          <zeebe:ioMapping>",
    // The enrollment target PR is the node's own `pr` (see the doc above). `context put` builds the
    // payload the worker's `readConvergeInput` parses; a null `pr` fails closed there.
    `            <zeebe:input ${attr("source", '=context put({}, "pr", if (is defined(pr)) then pr else null)')} target="payload" />`,
    `            <zeebe:input ${attr("source", `=[if (is defined(status) and status = ${feelStr(AGENT_SKIPPED_STATUS)}) then {from: ${feelStr(nodeId)}, name: "pr", value: if (is defined(pr)) then pr else null, skipped: true} else {from: ${feelStr(nodeId)}, name: "pr", value: if (is defined(pr)) then pr else null}]`)} target="boundFacts" />`,
    // The connector config is bound at THIS task's scope straight from the runner-seeded
    // `nodeInputs.<el>.enrollment` block — never from a subProcess-scoped variable that an agent emit
    // (`target`/`dedupeKey` are valid emit names) or the retry reset could overwrite/clear.
    `            <zeebe:input source="=nodeInputs.${el}.enrollment.target" target="target" />`,
    `            <zeebe:input source="=nodeInputs.${el}.enrollment.dedupeKey" target="dedupeKey" />`,
    // The delivery-run key: the connector job runs in the CALLED instance, so it resolves the owning run
    // (lineage root + steward opt-in) by this key rather than by its own process instance.
    // Bound from the runner seed, never the bare `runKey`: an agent `runKey` emit would shadow the
    // owning run key with its node-local value (PR #1907 review).
    `            <zeebe:input source="=nodeInputs.${el}.enrollment.runKey" target="deliveryRunKey" />`,
    // The caller node, so graph progress attributes a child incident onto `<el>_enroll`.
    `            <zeebe:input ${attr("source", `=${feelStr(el)}`)} target="nodeElement" />`,
    // Only the connector's fixed result metadata comes back (node-local on the subProcess).
    ...CONNECTOR_RESULT_LOCAL_VARS.map((v) => `            <zeebe:output source="=if (is defined(${v})) then ${v} else null" target="${v}" />`),
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    ...incoming.map((f) => `        <bpmn:incoming>${f}</bpmn:incoming>`),
    `        <bpmn:outgoing>${el}_e1</bpmn:outgoing>`,
    "      </bpmn:callActivity>",
    // Bounded: the agent task's `=nodeTimeout` boundary is withdrawn once the agent completes, so the
    // enrollment carries its OWN interrupting timer onto the node's timeout escalation — an unclaimed
    // or stalled enrollment escalates instead of parking the graph indefinitely.
    `      <bpmn:boundaryEvent id="${el}_enrollBe" name="Enrollment timed out" attachedToRef="${task}">`,
    `        <bpmn:outgoing>${el}_e2</bpmn:outgoing>`,
    `        <bpmn:timerEventDefinition id="${el}_enrollTed"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">=nodeTimeout</bpmn:timeDuration></bpmn:timerEventDefinition>`,
    "      </bpmn:boundaryEvent>",
  ];
}

/** The operator-facing "how do I resolve this" sentence appended to a service node's escalation
 * prompt (retry-node resolution): every escalation names its two exits so the task is actionable on
 * its own, without reading the BPMN. */
function escalationResolutionHint(nodeEmits: readonly DeliveryFact[], resumeEmits: readonly DeliveryFact[], isAgent: boolean): string {
  const retry =
    ` To resolve: choose Resolution "Retry this step" (${ESCALATION_DECISION_VAR}="${ESCALATION_DECISION_RETRY}") to re-run this node` +
    (isAgent ? " — the note is passed to the agent as guidance for the retry" : "");
  // Mirror the compiled topology (escalationTaskLines): a value-resumable Continue is offered ONLY when
  // the node declares EXACTLY ONE emit AND that emit is the required resume target. Gating on the
  // required count alone would promise a value field a node declaring two facts (one required) never
  // renders (issue #863 review, thread r4193902690).
  const names = (fs: readonly DeliveryFact[]): string => fs.map((e) => `'${e.name}'`).join("/");
  let proceed: string;
  if (nodeEmits.length === 1 && resumeEmits.length === 1) {
    proceed = `; or choose "Continue" and put the '${resumeEmits[0].name}' value in the value field (e.g. work finished out of band)`;
  } else if (nodeEmits.length > 1 && resumeEmits.length >= 1) {
    // A multi-declared node that still owes ≥1 REQUIRED emit: the resume-valid flag is hard-`false`, so
    // the post-escalation validation gate ALWAYS re-parks — Continue loops back HERE, it does NOT write
    // nulls or advance to a fallback branch (deliveryGraphCompiler.ts fail-closed loop; #863 review
    // r4194186490/r4194186441). Only "Retry this step" can produce the facts.
    proceed = `; "Continue" CANNOT resume this node and does NOT advance — the single value field cannot supply its ${names(nodeEmits)} facts, so it re-parks HERE until you choose "Retry this step" to actually produce them`;
  } else if (nodeEmits.length > 1) {
    // Multi-declared but NO required resume target downstream: the escalation is not validation-gated, so
    // Continue genuinely proceeds past the node to its default (fallback) branch.
    proceed = `; or choose "Continue" to proceed past this node to its default (fallback) branch — no downstream node requires its ${names(nodeEmits)} facts, and the single value field cannot supply them anyway`;
  } else {
    proceed = '; or choose "Continue" to proceed past this node';
  }
  return `${retry}${proceed}.`;
}

/** Grow a node-unique ROOT control var (`<el>_contractMet` / `<el>_retryRequested`) collision-free
 * (deterministic trailing `_`) against the node-local emit SOURCE vars ({@link factSourceVar}) that
 * share this node's flat subProcess scope. These controls are decided INSIDE the node's scope yet must
 * be READ by the OUTER gateways (Nano evaluates exclusive-gateway conditions against the ROOT vars
 * only), so they are published at root. But an emit whose source var equals the bare control name
 * (e.g. an agent emit literally named `n0_contractMet` on the first node `n0`, whose source var IS its
 * own name) is ALSO null-seeded node-local by {@link ioMappingLines} — and Nano's nearest-scope
 * propagation then writes the gate/escalation output into that LOCAL shadow instead of the root the
 * outer gateway reads, so the gateway never sees `true` and the producer can never pass (issue #863
 * review, thread r4199435326). Growing the control name clear of every emit source var removes the
 * whole class, exactly as {@link escalationResumeFlagVar} grows the resume-valid flag. */
function nodeControlVar(el: string, suffix: string, reservedTargets: readonly string[]): string {
  const reserved = new Set<string>(reservedTargets);
  let name = `${el}_${suffix}`;
  while (reserved.has(name)) name = `${name}_`;
  return name;
}

/** The node-unique ROOT boolean an escalation completion publishes for the retry gateway (see the
 * gateway-scope note in {@link serviceBodyLines}), grown collision-free ({@link nodeControlVar})
 * against the node's emit source vars so a same-named emit can neither shadow nor collide with it. The
 * SAME `reservedTargets` must be passed at the write and read sites so the grown name agrees. */
function retryRequestedVar(el: string, reservedTargets: readonly string[] = []): string {
  return nodeControlVar(el, "retryRequested", reservedTargets);
}

/** The retry-node resolution RESET shared by a service node's escalations (`__esc`, and an agent's
 * `__contract`): their per-escalation retry gates (built in {@link escalationTaskLines}) each loop
 * `─retry→` this single reset, which clears the node-local scratch then re-enters the task (`_r1`). The
 * reset (a none intermediate throw event carrying output mappings only — the compiler never emits a
 * scriptTask) clears the node-local decision and the previous attempt's emits (a rerun that succeeds
 * may report no status at all; a stale emit would otherwise be republished downstream) — plus, for an
 * agent, its FULL declared result set (every {@link AGENT_RESULT_LOCAL_VARS} field, so a stale
 * `blocked` status can't fail the contract gate again and a stale `transcriptUrl`/PR alias/other
 * optional field can't republish downstream) — plus each escalation's resume-valid flag
 * (`resumeFlagVars`, so a Retry can never leave a stale `true` that the next Continue's validation gate
 * would read) — and appends the operator's {@link ESCALATION_NOTE_VAR} to the agent prompt as retry
 * guidance. All targets are node-local (declared on the subProcess by `ioMappingLines`), so nothing
 * leaks to the root. `incoming` is each feeding escalation's retry branch (`${esc}Rr`). */
function retryResetLines(el: string, kind: "agent" | "connector", emits: readonly DeliveryFact[], resumeFlagVars: readonly string[], incoming: readonly string[], target: string): string[] {
  const isAgent = kind === "agent";
  const outputs: { source: string; target: string }[] = [];
  // Clear the node's declared emits for ANY emitting kind (agent or connector) so a retry never
  // republishes a stale value; for an agent, also clear the FULL declared result set
  // (AGENT_RESULT_LOCAL_VARS — every field declared node-local, not just the five self-reported status
  // fields) so a retried worker that omits an optional field (transcriptUrl, agentCheckpoint, a PR
  // alias, exitCode, …) cannot let the previous attempt's value republish downstream or surface in the
  // next escalation. For a connector, clear its fixed result metadata (CONNECTOR_RESULT_LOCAL_VARS) for
  // the same reason. The status/summary fields and prompt-guidance are agent-specific (a connector has
  // no self-reported status contract or prompt).
  const cleared = new Set<string>(isAgent ? AGENT_RESULT_LOCAL_VARS : CONNECTOR_RESULT_LOCAL_VARS);
  for (const f of emits) cleared.add(factSourceVar(kind, f));
  // Clear each escalation's resume-valid flag too (PR #876 flag × #863 retry): a Retry resets the
  // node-local scratch, so a stale `true` can never survive into the next Continue's validation gate.
  for (const v of resumeFlagVars) cleared.add(v);
  for (const v of cleared) outputs.push({ source: "=null", target: v });
  if (isAgent) {
    // Read the OPERATOR's note from the escalation-specific `escalationNote` control — NEVER the plain
    // `note`: `note` is a documented WORKER RESULT field (resources/prompts/plan.md returns one) that
    // nearest-scope propagation lands in this same subProcess scope, so reading it here would feed a
    // worker-produced note back to the agent as "Operator guidance" whenever the operator retries
    // WITHOUT a note (the form permits omitting it) — PR #863 Copilot "Previously missed".
    const hasNote = `(is defined(${ESCALATION_NOTE_VAR}) and ${ESCALATION_NOTE_VAR} != null and string(${ESCALATION_NOTE_VAR}) != "")`;
    // Re-derive from the RUNNER-SEEDED BASELINE (`nodeInputs.<el>.appendPrompt`), never the live
    // `appendPrompt`: the subProcess input seeds `appendPrompt` from `nodeInputs` only at subProcess
    // ENTRY, so on a retry re-entry the task still reads this var as the last reset left it — building
    // on the live value would carry the previous retry's note forward and ACCUMULATE one stale
    // "Operator guidance…" paragraph per consecutive retry.
    const seeded = `nodeInputs.${el}.appendPrompt`;
    const base = `(if (is defined(${seeded}) and ${seeded} != null) then ${seeded} + "\n\n" else "")`;
    outputs.push({
      source: `=if ${hasNote} then ${base} + "Operator guidance for this retry: " + string(${ESCALATION_NOTE_VAR}) else (if (is defined(${seeded})) then ${seeded} else null)`,
      target: "appendPrompt",
    });
  }
  // Clear the escalation controls (ESCALATION_LOCAL_VARS = decision/value/escalationNote), derived from
  // the ONE source so a renamed control can't drift a second hardcoded list. These are declared
  // node-local by ioMappingLines for BOTH kinds (agent and connector), so each clear lands in this
  // subProcess scope, never the shared root.
  //
  // Do NOT clear the plain `note` here. `note` is a WORKER RESULT field that is node-local ONLY for an
  // agent (it is in AGENT_RESULT_LOCAL_VARS, so the `cleared` result-set loop above already resets it on
  // an agent retry). A connector does NOT declare `note` node-local (CONNECTOR_RESULT_LOCAL_VARS omits
  // it, and it is neither an escalation control nor a connector emit), so an unconditional `note = null`
  // here would land at the SHARED ROOT — leaking null across the node-isolation boundary and clobbering a
  // parallel node's `note` — while for an agent it merely duplicates the `cleared` loop's reset
  // (deliveryGraphCompiler.ts:2181, PR #863 Copilot "Previously missed").
  for (const v of ESCALATION_LOCAL_VARS) outputs.push({ source: "=null", target: v });
  return [
    `      <bpmn:intermediateThrowEvent id="${el}_retry" name="Reset for retry">`,
    "        <bpmn:extensionElements>",
    "          <zeebe:ioMapping>",
    // PR #2019 review (#866): Retry loops back INSIDE the node sub-process, bypassing its entry preflight,
    // and every read on the retry path (this reset's `appendPrompt` baseline, the claim/lock gates) comes
    // from `nodeInputs`. Re-run the SAME guard as this event's input so a root-variable loss after entry
    // parks here on an incident (no blind job); restoring `nodeInputs` and resolving it re-runs the reset.
    `            <zeebe:input ${attr("source", nodeInputsPreflightFeel(el))} target="${NODE_INPUTS_PREFLIGHT_VAR}" />`,
    ...outputs.map((o) => `            <zeebe:output ${attr("source", o.source)} target="${o.target}" />`),
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    ...incoming.map((id) => `        <bpmn:incoming>${id}</bpmn:incoming>`),
    `        <bpmn:outgoing>${el}_r1</bpmn:outgoing>`,
    "      </bpmn:intermediateThrowEvent>",
    flow(`${el}_r1`, `${el}_retry`, target),
  ];
}

/** The node-unique internal resume-valid flag ({@link resumeValidVar}) an escalation publishes for its
 * post-escalation validation gate, GROWN collision-free (deterministic trailing `_`) against every
 * declared emit's source var (`reservedTargets`) plus the resumed required emits (PR #876 review). The
 * SAME computation must run in both {@link escalationTaskLines} (writer + gate condition) and the
 * {@link retryResetLines} reset (clear), so it lives in one shared helper. Returns `""` for a
 * non-resumable escalation (no flag). */
function escalationResumeFlagVar(
  esc: string,
  resume: { kind: DeliveryNode["kind"]; emits: readonly DeliveryFact[] } | undefined,
  reservedTargets: readonly string[],
): string {
  if (resume === undefined || resume.emits.length === 0) return "";
  const reserved = new Set<string>(reservedTargets);
  for (const f of resume.emits) reserved.add(factSourceVar(resume.kind, f));
  return growFlagClear(resumeValidVar(esc), reserved);
}

/** Grow a base internal-flag var ({@link resumeValidVar}) clear of a reserved set with a deterministic
 * trailing `_`, so a user-declared fact/control whose name happens to EQUAL the generated flag can never
 * shadow it. Shared by {@link escalationResumeFlagVar} (service-node emit-source vars) and the `human`
 * node's completion gate (whose declared emit fact NAME is null-seeded node-local by {@link
 * ioMappingLines} — a bare {@link resumeValidVar} would otherwise land in that null-seeded var and the
 * immediately-following completion gateway would read the stale `null`, re-parking a valid answer
 * forever; Copilot review #863, thread r4201222762). Returns the base unchanged when no collision, so
 * the common case emits byte-identical output. */
function growFlagClear(base: string, reserved: ReadonlySet<string>): string {
  let flag = base;
  while (reserved.has(flag)) flag = `${flag}_`;
  return flag;
}

/** `wait` body: `start → pr.readiness-probe (poll) → ready? → end`, escalating on not-ready or on the
 * `=probeTimeout` engine bound. The probe polls its OWN target, so an unrelated upstream event can
 * never flip it to ready (#274/S2 concurrency-correctness); the `pr` kind (S2) binds `mergedSha`. */
function waitBodyLines(el: string, node: Extract<DeliveryNode, { kind: "wait" }>, displayName: string): string[] {
  const nodeId = node.id;
  const name = escapeXml(displayName);
  const esc = escalationTaskElement(el, "wait");
  const emits = normaliseEmits(node);
  // `onTimeout` routing (#462): `escalate` (default) parks the not-ready-at-boundary token on a
  // human-completable escalation task; `continue` proceeds past the gate as not-ready WITHOUT a human
  // stop (a documented sharp edge — the downstream side-effecting node then runs without the awaited
  // fact). `fail` is rejected earlier at validation (blocked on engine terminate-end, #978), so it
  // never reaches here.
  //
  // NORMALISE (trim) `onTimeout` before the topology decision — `parseProbe` trims it
  // (`str(raw.onTimeout).trim()`) and the display/digest path uses `trimmedOrEmpty(p.onTimeout)`, so a
  // padded `" continue "` runs the SAME `continue` routing at the worker. Comparing the RAW value here
  // would emit the escalation branch for a `" continue "` the runtime treats as continue — the compiled
  // topology diverging from the requested (and digested) behaviour (issue #778 review — thread
  // deliveryGraphCompiler.ts:2012).
  const continueOnTimeout = trimmedOrEmpty(node.wait?.onTimeout) === "continue";
  // When the escalation is RESUMABLE (it grew a validation gate), its return flow `_i5` routes to the
  // GATE (not straight to the end) and the gate's valid branch flows to the end (PR #876 review).
  // Only a SINGLE-emit wait is genuinely value-resumable: the single escalation-form `value` field
  // cannot supply >1 distinct fact, and a wait gate has no Retry escape, so a MULTI-emit wait grows NO
  // validation gate (building one would wedge the token in an unresolvable loop — issue #863 review
  // r4198123619). A no-emit wait escalation flows `_i5` straight to the node end (an acknowledged,
  // value-less continue); a multi-emit one re-arms the gate instead (issue #878, below).
  const waitResumed = !continueOnTimeout && emits.length === 1;
  // Issue #878: a MULTI-emit wait escalation must FAIL CLOSED. Proceeding to the node end would release
  // every fact-qualified consumer with null facts (the #872 class). It cannot be value-resumed (one value
  // field, several facts) and has no Retry gate, so its Continue RE-ARMS the gate: `_i5` loops back into
  // the probe loop (fresh `probeTimeout` bound), and the node stays parked until a probe goes ready and
  // binds every fact. The loop always has an exit (the world becoming ready), so it never wedges.
  const waitRearm = !continueOnTimeout && emits.length > 1;
  // Issue #878 review (r4941368194): `ready = true` alone does not prove every fact was BOUND — a probe
  // can report ready without e.g. a `mergedSha`. For a re-arming multi-emit wait both ready exits
  // (`_li2` in-loop, `_i7` at the boundary) therefore also require every emitted fact's source var to be
  // non-null: an in-loop ready-without-facts keeps polling, a boundary one escalates (and re-arms), so a
  // consumer is never released with a null fact. Issue #1028 (PR #1302 review r4958029495): a wait
  // satisfied as SKIPPED publishes null for EVERY emit (and the skip marker), so the typed `waitSkipped`
  // flag bypasses the value-presence checks — otherwise a skipped multi-emit wait polls until escalation.
  // The cell's in-loop ready exit checks the SAME facts as data (`requiredFacts`): an in-loop
  // ready-without-facts keeps polling inside the cell; the caller's `_lastGw` re-checks `readyCond`.
  const requiredFactsFeel = `[${(waitRearm ? [...new Set(emits.map((f) => factSourceVar(node.kind, f)))] : []).map((v) => feelStr(v)).join(", ")}]`;
  const readyCond = escapeXml(
    waitRearm
      ? `=ready = true and (${WAIT_SKIPPED_FEEL} or (${[...new Set(emits.map((f) => factSourceVar(node.kind, f)))].map((v) => `${v} != null`).join(" and ")}))`
      : "=ready = true",
  );
  // Defect A: read-only probe diagnostics seeded onto the escalation task so the operator/agent can
  // tell a genuine "not published yet" from a transient false-negative — the probe's last detail, the
  // resolved target/match, and a compact summary of the candidate releases the probe observed.
  const diagnosticInputs = [
    { source: "=if (is defined(detail)) then detail else null", target: "probeDetail" },
    { source: "=if (is defined(observed)) then observed else null", target: "observedReleases" },
    { source: `=if (is defined(probe.target)) then probe.target else nodeInputs.${el}.probe.target`, target: "probeTarget" },
    { source: `=nodeInputs.${el}.probe.match`, target: "probeMatch" },
  ];
  return [
    `      <bpmn:startEvent id="${el}_start"><bpmn:outgoing>${el}_i0</bpmn:outgoing></bpmn:startEvent>`,
    // Issue #1812 (option b): the probe loop + its `=probeTimeout` bound + the boundary last attempt are a
    // `callActivity` into the shared `wait-probe` cell; the per-node escalation / validation gate / re-arm
    // stays HERE in the caller, so `deliveryHuman`'s element-id-derived escalation identity is unchanged.
    // The per-node FEEL the loop needs (#878 ready-requires-bound-facts) is passed as DATA
    // (`requiredFacts`), and the cell returns the probe result explicitly (no blanket propagation), so a
    // parallel sibling's child variables can never leak into this node.
    `      <bpmn:callActivity id="${el}_probeLoop" name="Probe readiness: ${name}">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:calledElement processId="${WAIT_PROBE_PROCESS_ID}" propagateAllChildVariables="false" />`,
    "          <zeebe:ioMapping>",
    `            <zeebe:input ${attr("source", `=${requiredFactsFeel}`)} target="requiredFacts" />`,
    `            <zeebe:input ${attr("source", `=${feelStr(el)}`)} target="nodeElement" />`,
    // The node's resolved probe config is passed explicitly (a called instance must not depend on
    // implicit parent-variable propagation).
    '            <zeebe:input source="=gateKey" target="gateKey" />',
    '            <zeebe:input source="=probe" target="probe" />',
    '            <zeebe:input source="=probeTimeout" target="probeTimeout" />',
    '            <zeebe:input source="=probePollEvery" target="probePollEvery" />',
    '            <zeebe:output source="=if (is defined(ready)) then ready else null" target="ready" />',
    '            <zeebe:output source="=if (is defined(detail)) then detail else null" target="detail" />',
    '            <zeebe:output source="=if (is defined(resolvedArtifact)) then resolvedArtifact else null" target="resolvedArtifact" />',
    '            <zeebe:output source="=if (is defined(mergedSha)) then mergedSha else null" target="mergedSha" />',
    '            <zeebe:output source="=if (is defined(prCount)) then prCount else null" target="prCount" />',
    // The `pr` kind's `released` match (#1493) binds the release tag that shipped the merge commit.
    ...(node.wait.kind.trim() === "pr" ? ['            <zeebe:output source="=if (is defined(releasedTag)) then releasedTag else null" target="releasedTag" />'] : []),
    // The `issue` kind's `closed-by-pr-merged` match (#997) binds the closing PR under the DEDICATED
    // `closingPr` name (never the bare shared `pr`), lifted ONLY for an `issue` wait.
    // Issue #1887: a `pr` wait lifts it too — the PR it observed (or the adopted replacement for an awaited
    // PR closed unmerged), so a `pr`-typed emit carries the replacement as the node's bound pr fact.
    ...(node.wait.kind.trim() === "issue" || node.wait.kind.trim() === "pr" ? ['            <zeebe:output source="=if (is defined(closingPr)) then closingPr else null" target="closingPr" />'] : []),
    '            <zeebe:output source="=if (is defined(observed)) then observed else null" target="observed" />',
    '            <zeebe:output source="=if (is defined(waitSkipped)) then waitSkipped else null" target="waitSkipped" />',
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_i0</bpmn:incoming>`,
    ...(waitRearm ? [`        <bpmn:incoming>${el}_i5</bpmn:incoming>`] : []),
    `        <bpmn:outgoing>${el}_i6</bpmn:outgoing>`,
    "      </bpmn:callActivity>",
    `      <bpmn:exclusiveGateway id="${el}_lastGw" name="ready after boundary?" default="${el}_i4">`,
    `        <bpmn:incoming>${el}_i6</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_i7</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_i4</bpmn:outgoing>`,
    "      </bpmn:exclusiveGateway>",
    ...(continueOnTimeout
      ? []
      : escalationTaskLines(
          esc,
          nodeId,
          [`${el}_i4`],
          `${el}_i5`,
          waitEscalationContextFeel(nodeId, waitRearm ? emits : []),
          // A resumed wait-gate escalation is VALIDATED by the post-escalation gate (`validTarget`) so
          // an omitted/malformed operator value re-parks instead of threading null onto the emit the
          // downstream consumer binds (PR #876 review). Only a SINGLE-emit wait is value-resumable, so
          // `validTarget` (and the gate it drives) is provided ONLY then — a multi-emit wait has no
          // escapable resume and so grows no gate (issue #863 review r4198123619).
          { resume: { kind: node.kind, emits }, diagnosticInputs, displayName, reservedTargets: emits.map((f) => factSourceVar(node.kind, f)), ...(emits.length === 1 ? { validTarget: `${el}_end` } : {}) },
        )),
    // On `continue`, the not-ready-at-boundary branch (`_i4`) proceeds straight to the node end (no
    // human stop, no `_i5` escalation-return flow); on `escalate` it parks on the escalation task,
    // which returns via `_i5`. A RESUMABLE escalation routes `_i5` to its validation gate (not straight
    // to the end), so a value-less/invalid resume can never bypass the gate (PR #876 review).
    `      <bpmn:endEvent id="${el}_end">${continueOnTimeout ? `<bpmn:incoming>${el}_i4</bpmn:incoming>` : waitResumed ? `<bpmn:incoming>${esc}Vok</bpmn:incoming>` : waitRearm ? "" : `<bpmn:incoming>${el}_i5</bpmn:incoming>`}<bpmn:incoming>${el}_i7</bpmn:incoming></bpmn:endEvent>`,
    flow(`${el}_i0`, `${el}_start`, `${el}_probeLoop`),
    flow(`${el}_i6`, `${el}_probeLoop`, `${el}_lastGw`),
    `      <bpmn:sequenceFlow id="${el}_i7" name="ready" sourceRef="${el}_lastGw" targetRef="${el}_end"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${readyCond}</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    `      <bpmn:sequenceFlow id="${el}_i4" name="not ready" sourceRef="${el}_lastGw" targetRef="${continueOnTimeout ? `${el}_end` : esc}" />`,
    ...(continueOnTimeout ? [] : [flow(`${el}_i5`, esc, waitResumed ? `${esc}Vg` : waitRearm ? `${el}_probeLoop` : `${el}_end`)]),
  ];
}

/** `human` body: the S3 scheduled user-task (`delivery-human-task__<el>`) + generic form + assignment
 * + SLA. On completion the form's captured typed value is output (`humanEmitValue`/`humanEmitArtifact`
 * — the subProcess ioMapping then publishes it as the node's fact); on SLA expiry the node records an
 * `escalated` outcome and settles (bounded — the graph cannot silently wedge). Mirrors the standalone
 * `delivery-human.bpmn` shape, reusing the S3 form + emit-var contract (`deliveryHuman.ts`).
 *
 * `singleEmit` (the node's ONE declared fact, when it declares exactly one) lets a bespoke explicit
 * form capture its value under the FACT'S OWN NAME — the same precedence `bindHumanEmits` honours
 * (fact name first, then the canonical `value`/`resolvedArtifact` keys). The userTask output source
 * therefore prefers `<factName>` and falls back to the canonical control, so a custom form keyed on the
 * fact (`{ approval: "yes" }` for an `approval` emit) publishes its value instead of NULL, while the
 * generic/publish/ack forms (which capture `value`/`resolvedArtifact`) are unaffected (PR #863 review,
 * thread deliveryGraphCompiler.ts:1929). Fact names are `FACT_NAME_PATTERN`-constrained
 * (`[A-Za-z_][A-Za-z0-9_]*`), so the name embeds safely as a FEEL identifier. The selected value is then
 * COERCED/VALIDATED to the emit's declared type via {@link coerceFactValueFeel} (the same typed-binding
 * contract the escalation resume uses), so a bespoke `boolean`/`number` form publishes a real FEEL
 * boolean/number — not the raw string `"true"`/`"1"` that a downstream guarded split (`= true`/`= 1`)
 * would never match (PR #863 thread r4189815989). */
function humanBodyLines(el: string, displayName: string, formId: string, singleEmit?: DeliveryFact, preferFactName = false, requiredEmit = false): string[] {
  const task = humanTaskElement(el);
  // The canonical capture key for the single emit's TYPE (artifact → the publish form's
  // `resolvedArtifact`; anything else → the generic form's `value`). `selectExpr(canonical)` is a bare
  // (no leading `=`) null-safe FEEL expression; when `preferFactName` (an EXPLICIT bespoke form only) it
  // reads `<factName>` first, then the canonical control — a built-in form's fixed control otherwise.
  // The fact-named read is STRINGABILITY-guarded (`string(<factName>) != null`) because `is defined(X)`
  // is TRUE and `X != null` holds for a FEEL BUILTIN function (`count`, `sum`, …) when a blank form
  // leaves no task variable of that name — so a bare presence guard would SELECT the builtin FUNCTION as
  // the `then` arm for the emit. The number/boolean coercers reject a non-stringable operand, but the text
  // types (`string`/`version`/`url`/`pr`) pass the selection through verbatim and the artifact source is
  // never coerced, so without this guard those fact types would select the builtin function rather than
  // fall back to the canonical control / null. On the pinned WASM engine a function-valued selection is
  // itself folded to null before it can be published (a FEEL variable binding cannot hold a function), so
  // the guard is defence-in-depth THERE — but it is NOT a no-op: it makes the null-fold explicit and
  // engine-independent (an engine that published the function instead would corrupt the fact or incident
  // on the downstream io-mapping), and it is what the compiler-level FEEL assertion in
  // `deliveryGraphCompiler.test.ts` pins red-before/green-after. `string(<builtin>)` folds to null, so the
  // guard falls back to the canonical control / null; a real captured TEXT value stringifies to itself and
  // is still selected. The guard sits ONLY on the fact-named candidate — the canonical `resolvedArtifact`
  // object in the else arm is untouched, so a genuine object handle still passes through (Copilot review
  // #863, "Guard fact names that shadow FEEL builtins").
  const selectExpr = (canonical: string): string =>
    singleEmit !== undefined && preferFactName
      ? `if (is defined(${singleEmit.name}) and ${singleEmit.name} != null and string(${singleEmit.name}) != null) then ${singleEmit.name} else if (is defined(${canonical})) then ${canonical} else null`
      : `if (is defined(${canonical})) then ${canonical} else null`;
  // A form captures the selected value as TEXT (a textfield, or an explicit form's fact-named control), so
  // the non-artifact single emit must be VALIDATED against the fact's declared type AND COERCED to it
  // before writing `humanEmitValue` — the SAME type-aware, fail-closed contract the escalation resume
  // enforces. That contract is absorbed into {@link coerceFactValueFeel}, whose per-type arm now VALIDATES
  // (not merely coerces) the selection: `boolean`/`number` already failed closed on an unparseable entry,
  // and `string`/`version`/`url`/`pr` now fail closed on a value that does not match the declared type's
  // grammar — so a generic/custom form can no longer publish a blank string, a malformed version/URL, or an
  // invalid PR ref directly downstream (PR #863 review 5430718031, "Validate human-task fact values before
  // publishing"). (The validity test is folded INTO the coercion's single `if` rather than wrapped in an
  // outer `if (resumeValueCondition(…)) then …` because the pinned engine mis-evaluates a nested
  // `if…then…else` selection inside that outer guard — verified engine-native: valid entries routed to the
  // default branch. Folding the check into the one `if` keeps the working single-level shape.)
  const valueSource =
    singleEmit !== undefined && singleEmit.type !== "artifact"
      ? `=${coerceFactValueFeel(singleEmit, selectExpr("value"))}`
      : "=if (is defined(value)) then value else null";
  // The artifact source is likewise VALIDATED before publish: the publish form's `required` rule checks
  // only PRESENCE, so a value like `not-an-artifact` was accepted and propagated downstream despite the
  // canonical `pkg@version` handle contract (PR #863 review 5430718031, "Validate human artifact handles
  // before publishing"). Gate it on the SAME artifact grammar the escalation resume enforces
  // (`resumeValueCondition`'s artifact arm — scoped-package aware), fail closed to null. An artifact handle
  // is a text reference, so the valid arm publishes the selection verbatim (no coercion). The guard is a
  // FLAT `matches(trim(string(…)))` on the selection — NOT `resumeValueCondition`'s full form, whose
  // `is defined(<nested if…else>)` presence conjunct the pinned engine mis-evaluates when the selection is
  // a compound `if…then…else` (verified engine-native: a valid handle routed to null). `string(…) != null`
  // is the null-safe presence/stringability test; `matches()` is null-safe (a non-match yields false).
  const artifactSource =
    singleEmit !== undefined && singleEmit.type === "artifact"
      ? (() => {
          const sel = selectExpr("resolvedArtifact");
          const s = `string(${sel})`;
          return `=if (${s} != null and matches(trim(${s}), "^@?[^@\\\\s]+@v?\\\\d[\\\\w.+-]*$") = true) then ${sel} else null`;
        })()
      : "=if (is defined(resolvedArtifact)) then resolvedArtifact else null";
  // FAIL-CLOSED COMPLETION GATE (PR #863 review, thread r4198662345): a human node whose single emit is a
  // downstream-REQUIRED fact must not publish an invalid (null-coerced) value onward — the edge to the
  // consumer is unconditional and a human node has no worker contract gate or Retry path, so a null here
  // activates the consumer with a null required fact. Mirror the escalation resume's fail-closed shape:
  // the task's OWN output mapping computes a validity flag from the SAME `selectExpr` SELECTION the emit
  // publishes (so an explicit bespoke form's fact-named control is validated, not a bare always-absent
  // field) via {@link resumeValueCondition} (the SAME per-type grammar the escalation resume enforces —
  // presence included, so a blank required entry is invalid too), and a post-task exclusive gateway routes
  // a VALID completion to the node end while an INVALID one loops back to the human task for re-entry (the
  // human analogue of a re-park — a human node has no separate escalation twin to re-park onto). The flag is
  // the node-unique {@link resumeValidVar} (the emit source is the fixed `humanEmitValue`/
  // `humanEmitArtifact`, never the fact's own name) — GROWN collision-free (via {@link growFlagClear})
  // against this node's node-local null-seeded vars (HUMAN_RESULT_LOCAL_VARS + the declared emit's fact
  // NAME, which `ioMappingLines` null-seeds node-local). A required single emit named EXACTLY this flag
  // would otherwise land the flag in that node-local null-seed and the completion gateway would read the
  // stale `null`, re-parking a valid answer forever (Copilot review #863, thread r4201222762 — the same
  // shadow class `escalationResumeFlagVar` already dodges for service-node emits).
  // Grown ONLY when the single emit is required — a routing-only/unconsumed emit keeps the direct
  // `task → end` flow (a routing-only null just takes a guarded split's deadlock-safe default, exactly
  // like the escalation resume's no-required-target case). The gateway routes on the SIMPLE
  // `<flag> = true` boolean (a gateway ioMapping is not visible downstream in the pinned engine —
  // verified — so the validity is computed here on the task output, not on the gateway).
  const gateRequired = requiredEmit && singleEmit !== undefined;
  const flagVar = growFlagClear(
    resumeValidVar(task),
    new Set<string>([...HUMAN_RESULT_LOCAL_VARS, ...(singleEmit !== undefined ? [singleEmit.name] : [])]),
  );
  // The completion-validity flag MUST validate the SAME selection the emit publishes (`selectExpr`), not
  // the BARE canonical control: for an EXPLICIT bespoke form (`preferFactName`) the emit reads the
  // fact-named control (`<singleEmit.name>`) FIRST, so a flag keyed on the bare `value`/`resolvedArtifact`
  // would read an always-undefined field and reject a GENUINELY VALID explicit-form completion forever —
  // the gateway's `_cbad` default re-parks the human every round until the SLA escalates (a correct human
  // answer could never complete an explicit-form required-emit node). Mirror the emit's selection and feed
  // it to `resumeValueCondition` with a FLAT `string(sel) != null` presence override — NOT the default
  // `is defined(<compound>)` presence, which the pinned engine mis-evaluates on a compound
  // `if…then…else` selection (the same reason `artifactSource` uses a flat `matches(trim(string(…)))`).
  const validitySource = (() => {
    if (singleEmit === undefined) return "=false";
    const sel = selectExpr(singleEmit.type === "artifact" ? "resolvedArtifact" : "value");
    return `=if ${resumeValueCondition(singleEmit, sel, `string(${sel}) != null`)} then true else false`;
  })();
  const cell = `${el}_humanCell`;
  const endEvent = `      <bpmn:endEvent id="${el}_end"><bpmn:incoming>${gateRequired ? `${el}_cok` : `${el}_hdone`}</bpmn:incoming></bpmn:endEvent>`;
  const completionGate: string[] = gateRequired
    ? [
        `      <bpmn:exclusiveGateway id="${el}_cg" name="required fact valid?" default="${el}_cbad">`,
        `        <bpmn:incoming>${el}_hdone</bpmn:incoming>`,
        `        <bpmn:outgoing>${el}_cok</bpmn:outgoing>`,
        `        <bpmn:outgoing>${el}_cbad</bpmn:outgoing>`,
        "      </bpmn:exclusiveGateway>",
        `      <bpmn:sequenceFlow id="${el}_cok" name="valid" sourceRef="${el}_cg" targetRef="${el}_end"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${flagVar} = true</bpmn:conditionExpression></bpmn:sequenceFlow>`,
        `      <bpmn:sequenceFlow id="${el}_cbad" name="invalid — re-enter" sourceRef="${el}_cg" targetRef="${cell}" />`,
      ]
    : [];
  // Issue #1916: the user task + its SLA live in the ONE shared `delivery-human` cell (a callActivity);
  // the node is identified by the `nodeId`/`nodeElement` inputs on the child instance plus its parent
  // lineage (`resolveDeliveryHumanTask`), never by a per-node element id. The per-node typed-emit
  // coercion and the required-fact completion gate stay HERE in the caller: the cell returns the raw
  // captured controls (its task has no output mapping), and this callActivity's output mapping selects,
  // coerces and validates them exactly as the formerly-inlined task's output mapping did.
  const guarded = (v: string): string => `=if (is defined(${v})) then ${v} else null`;
  return [
    `      <bpmn:startEvent id="${el}_start"><bpmn:outgoing>${el}_i0</bpmn:outgoing></bpmn:startEvent>`,
    `      <bpmn:callActivity id="${cell}" name="Delivery: human step — ${escapeXml(displayName)}">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:calledElement processId="${DELIVERY_HUMAN_PROCESS_ID}" propagateAllChildVariables="false" />`,
    "          <zeebe:ioMapping>",
    `            <zeebe:input ${attr("source", guarded("nodeId"))} target="nodeId" />`,
    `            <zeebe:input ${attr("source", `=${feelStr(el)}`)} target="nodeElement" />`,
    // The node's RESOLVED form key (an explicit `human.formKey` is operator-supplied text — `feelStr`
    // quotes it as a FEEL string literal and `attr()` escapes the attribute). The cell's static
    // `formDefinition` is the generic default; the Tasks inbox renders this per-node key instead.
    `            <zeebe:input ${attr("source", `=${feelStr(formId)}`)} target="formKey" />`,
    `            <zeebe:input ${attr("source", guarded("prompt"))} target="prompt" />`,
    `            <zeebe:input ${attr("source", `=if (is defined(nodeInputs.${el}.emits)) then nodeInputs.${el}.emits else []`)} target="emits" />`,
    `            <zeebe:input ${attr("source", guarded("escalationAssignee"))} target="escalationAssignee" />`,
    `            <zeebe:input ${attr("source", guarded("escalationCandidateGroup"))} target="escalationCandidateGroup" />`,
    '            <zeebe:input source="=escalationSlaTimeout" target="escalationSlaTimeout" />',
    `            <zeebe:output ${attr("source", '=if (is defined(humanOutcome) and humanOutcome = "escalated") then "escalated" else "completed"')} target="humanOutcome" />`,
    `            <zeebe:output ${attr("source", valueSource)} target="humanEmitValue" />`,
    `            <zeebe:output ${attr("source", artifactSource)} target="humanEmitArtifact" />`,
    `            <zeebe:output ${attr("source", "=if (is defined(note)) then note else null")} target="humanNote" />`,
    // The completion-gate validity flag — computed from the SAME `selectExpr` selection the emit uses.
    ...(gateRequired ? [`            <zeebe:output ${attr("source", validitySource)} target="${flagVar}" />`] : []),
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_i0</bpmn:incoming>`,
    // The invalid completion loops back to re-enter the cell (a fresh child task for a value correction).
    ...(gateRequired ? [`        <bpmn:incoming>${el}_cbad</bpmn:incoming>`] : []),
    `        <bpmn:outgoing>${el}_i1</bpmn:outgoing>`,
    "      </bpmn:callActivity>",
    `      <bpmn:exclusiveGateway id="${el}_hgw" name="SLA elapsed?" default="${el}_hdone">`,
    `        <bpmn:incoming>${el}_i1</bpmn:incoming>`,
    `        <bpmn:outgoing>${el}_i2</bpmn:outgoing>`,
    `        <bpmn:outgoing>${el}_hdone</bpmn:outgoing>`,
    "      </bpmn:exclusiveGateway>",
    `      <bpmn:sequenceFlow id="${el}_i2" name="escalated" sourceRef="${el}_hgw" targetRef="${el}_escEnd"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=humanOutcome = "escalated"</bpmn:conditionExpression></bpmn:sequenceFlow>`,
    endEvent,
    `      <bpmn:endEvent id="${el}_escEnd" name="Escalated">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:ioMapping><zeebe:input ${attr("source", '="escalated"')} target="humanOutcome" /></zeebe:ioMapping>`,
    "        </bpmn:extensionElements>",
    `        <bpmn:incoming>${el}_i2</bpmn:incoming>`,
    "      </bpmn:endEvent>",
    flow(`${el}_i0`, `${el}_start`, cell),
    flow(`${el}_i1`, cell, `${el}_hgw`),
    // A completion routes through the gate (when the single emit is required) or straight to the end.
    flow(`${el}_hdone`, `${el}_hgw`, gateRequired ? `${el}_cg` : `${el}_end`),
    ...completionGate,
  ];
}

/** A bounded node's escalation user task — a human-completable stop (`isDeliveryHumanElement`
 * convention) that a human OR an agent (ADR 0046) answers to unstick a stalled node. `contextFeel` is
 * a FEEL expression yielding the context line seeded onto the generic form's read-only prompt field
 * (issue #499) — e.g. "Node n1 (senior:feature) exceeded its SLA (PT30M); …" — so the operator can see
 * WHICH node timed out and that in-flight work may already exist, instead of a blank form.
 *
 * `opts.resume` turns an inert escalation into a RESUMABLE one (issue #514 Defect B): when the parked
 * `wait` node declares emits, the form must both PRESENT its typed-value field (so `emitMode`/
 * `emitLabel` are derived from those emits, not forced to "none") and, on completion, MAP the
 * operator-supplied value onto the node's emit-source variable (`detail` for scalar/version,
 * `resolvedArtifact` for artifact, `mergedSha` for a merge oid — {@link factSourceVar}). Without that
 * mapping a naive resume publishes `<el>_<fact> = null`, silently starving the downstream consumer.
 * `opts.diagnosticInputs` seeds read-only probe context (issue #514 Defect A) onto the same task so the
 * operator can see WHY the gate escalated (its last probe detail + observed candidate releases). */

/** The ONE canonical runtime normalization a captured escalation/human-form text value is folded
 * through before a `boolean`/`number` gate or coercion reads it: `lower case(trim(string(...)))`. The
 * validity gate ({@link resumeValueCondition}) and the typed bind ({@link coerceFactValueFeel}) MUST
 * share it, or a value one accepts the other converts differently — e.g. `" true "` passes a trimming
 * gate but a non-trimming coercion publishes the wrong boolean, and `"TRUE"` a case-folding coercion
 * accepts but a non-folding gate rejects (#863 review r4194186383). Deriving both from this single
 * expression makes "gate accepts ⇒ coercion binds the same value" structurally true, not coincidental. */
function normalizedBoolNumberFeel(rawExpr: string): string {
  return `lower case(trim(string(${rawExpr})))`;
}

/** Coerce/validate a captured form value — a null-safe FEEL expression `rawExpr` yielding the operator's
 * entry (string-valued text, or null when absent) — to a single emit's declared {@link DeliveryFact.type},
 * so the published fact is a REAL FEEL value and not an untyped string. One source of truth shared by the
 * escalation-resume validation gate (the {@link escalationTaskLines} output mapping, which coerces the
 * resumed `value` when `resumeValueCondition` accepts it) and the bespoke single-emit human-form
 * source ({@link humanBodyLines}), so the two typed-publish paths cannot drift (PR #863 threads
 * r4182488193 / r4189815989). Returns a bare expression WITHOUT a leading `=`.
 *   • `boolean` — accept the literal `"true"`/`"false"`, case-insensitively AND
 *     surrounding-whitespace-trimmed via the shared {@link normalizedBoolNumberFeel}
 *     (`lower case(trim(string(…)))`); anything else is invalid and yields null. (The pinned engine's
 *     FEEL `matches` does not support an inline `(?i:…)` flag — verified against the WASM engine — so
 *     case-insensitivity is done by lower-casing the input, not the pattern.) The validity gate
 *     ({@link resumeValueCondition}) folds the SAME normalization, so a value it accepts coerces to the
 *     SAME boolean here (#863 review r4194186383). An already-boolean control value round-trips
 *     correctly: `string(true)` → `"true"` passes the same gate.
 *   • `number` — `number(trim(string(value)))` parses the trimmed numeric text (matching the gate's
 *     `trim(string(…))`); an unparseable entry yields null.
 *   • every other type (`string`/`url`/`version`/`pr`/`artifact`) is text-valued already — pass through.
 * The defined FAILURE PATH for invalid input is `null`, so a required-emit producer gate escalates and a
 * guarded split takes its deadlock-safe default rather than routing on a mistyped value. `definedGuard`,
 * when given, wraps the passthrough/branch in an outer `is defined(...)` for a raw name that may be
 * entirely absent (the escalation `value` control); a `rawExpr` already null-safe (the human-form
 * selection expression) passes none. */
function coerceFactValueFeel(fact: DeliveryFact, rawExpr: string, definedGuard?: string): string {
  const pre = definedGuard ? `${definedGuard} and ` : "";
  // Parenthesise rawExpr wherever it stands as a BARE infix operand (`(rawExpr) != null`): a caller may
  // pass a COMPOUND `if … then … else null` selection expression (the bespoke/generic human-form
  // `selectExpr`), and FEEL's `else` arm is GREEDY — an unparenthesised `if C then x else null != null
  // and matches(…)` parses as `if C then x else (null != null and matches(…))`, so when the field is
  // defined the whole coercion guard collapses to the raw entry and `if ("true") then … else null`
  // (a non-boolean condition) publishes NULL, silently defeating the coercion for every bespoke/generic
  // boolean & number human form (the escalation path passes the bare name `value`, so it was unaffected —
  // which is why the string-shape unit tests never caught it; empirically confirmed on the WASM engine).
  // The `string(rawExpr)`/`number(rawExpr)` sites are already bounded by their call parens, and the
  // passthrough `then rawExpr else null` has no trailing operator, so only the `!= null` operand needs it.
  const operand = `(${rawExpr})`;
  switch (fact.type) {
    case "boolean": {
      // Share the gate's EXACT normalization ({@link normalizedBoolNumberFeel}) so a value the validity
      // gate ({@link resumeValueCondition}) accepts coerces to the SAME boolean here — `" true "`/`"TRUE"`
      // can never be accepted-then-mis-published (#863 review r4194186383).
      const norm = normalizedBoolNumberFeel(rawExpr);
      // NULL-SAFE the normalization exactly like the number arm below: `operand != null` does NOT prove the
      // operand is STRINGABLE, so a fact name colliding with a FEEL builtin (`count`, …) left blank resolves
      // the selection operand to the builtin FUNCTION and `lower case(trim(string(<function>)))` throws a
      // runtime INCIDENT. Guard with `string(rawExpr) != null` (null-safe, short-circuits the normalization).
      return `if (${pre}${operand} != null and string(${rawExpr}) != null and matches(${norm}, "^(true|false)$")) then ${norm} = "true" else null`;
    }
    case "number":
      // TRIM/stringify to match the gate's `trim(string(...))` (#863 review r4194186383): the gate accepts
      // `" 42 "`, so the bind must parse the same trimmed text — a bare `number(" 42 ")` yields null,
      // breaking the "gate accepts ⇒ bind is non-null" invariant.
      // NULL-SAFE the trim: `string(rawExpr) != null` must guard it, because `operand != null` does NOT
      // prove the operand is STRINGABLE. When the fact name collides with a FEEL builtin (`count`, `sum`,
      // …), a blank human form leaves the variable unset, so the `is defined(count) and count != null`
      // selection operand resolves to the builtin FUNCTION (is-defined ⇒ true, function ≠ null), and
      // `trim(string(<function>))` throws `trim: expected a string, got null` — a runtime INCIDENT rather
      // than the intended null (the pre-round `number(rawExpr)` folded it to null; this restores that
      // null-safety while keeping the trim). `string(…)` itself is null-safe (yields null, no incident),
      // so the guard evaluates cleanly and short-circuits the trim away for any non-stringable operand.
      return `if (${pre}${operand} != null and string(${rawExpr}) != null) then number(trim(string(${rawExpr}))) else null`;
    case "string":
    case "version":
    case "url":
    case "pr": {
      // TEXT-VALUED types were previously passed through UNCHANGED — so a human form could publish a blank
      // string, a malformed version/URL, or an invalid PR ref directly downstream despite the declared
      // fact type (PR #863 review 5430718031, "Validate human-task fact values before publishing"). Fold
      // the SAME type-aware validity grammar the escalation resume gate ({@link resumeValueCondition})
      // enforces into this single `if`, failing CLOSED to null on a non-conforming entry. The grammar is
      // applied as a FLAT `matches(...)`/`trim(...)` on `string(rawExpr)` (null-safe, no
      // `is defined(<nested if…else>)` — the pinned engine mis-evaluates that compound inside an outer
      // guard, verified engine-native). The valid arm publishes the selection VERBATIM (these types need
      // no coercion), so a real captured value round-trips unchanged.
      const s = `string(${rawExpr})`;
      const grammar =
        fact.type === "string"
          ? `trim(${s}) != ""`
          : fact.type === "version"
            ? `matches(trim(${s}), "^v?\\\\d[\\\\w.+-]*$") = true`
            : fact.type === "url"
              ? `matches(trim(${s}), "^[A-Za-z][A-Za-z0-9+.-]*://") = true`
              : `matches(lower case(trim(${s})), "^(([^/#]+/[^/#]+)#(\\\\d+)|((https?://)?(www\\\\.)?github\\\\.com/[^/]+/[^/]+/pull/\\\\d+([/?#].*)?))$") = true`;
      return `if (${pre}${operand} != null and ${s} != null and ${grammar}) then ${rawExpr} else null`;
    }
    default:
      return definedGuard ? `if (${definedGuard}) then ${rawExpr} else null` : rawExpr;
  }
}

function escalationTaskLines(
  esc: string,
  nodeId: string,
  incoming: readonly string[],
  outgoing: string,
  contextFeel: string,
  opts?: {
    /** `emits` are the escalation's RESUME targets (the facts a Continue value may publish); for a
     * `wait` node this is the node's full declared-emit set, but for an `agent`/`connector` it is only
     * the REQUIRED subset a downstream node binds. `declaredEmits` is the node's FULL declared-emit set
     * — it drives SPEC 13.3's hard cardinality rule (value-resume ONLY when exactly one emit is
     * declared), which the required-count alone cannot see (issue #863 review, thread r4193902690).
     * Defaults to `emits` for the `wait` case where the two sets coincide. */
    resume?: { kind: DeliveryNode["kind"]; emits: readonly DeliveryFact[]; declaredEmits?: readonly DeliveryFact[] };
    diagnosticInputs?: readonly { source: string; target: string }[];
    displayName?: string;
    /** The node element whose retry gate this escalation feeds (#863): the completion publishes the
     * node-unique `<el>_retryRequested` boolean from the node-local `decision`, and the tail grows a
     * retry gate (`${esc}Rg`) routing Retry to the shared reset `${retryElement}_retry`. Absent for a
     * `wait`-gate escalation (resolution is "supply the awaited value", never "re-run the probe loop"). */
    retryElement?: string;
    /** The element the resume-validation gate's VALID branch flows to (the node end). Required iff
     * `resume` carries emits — a resumable escalation's Continue never routes straight to its end. */
    validTarget?: string;
    /** Where a non-resumable Continue flows (the node end). Defaults to `${retryElement}_end`; an agent
     * passes its repo-lock release gateway (issue #1348) so no end path skips the release. */
    endTarget?: string;
    /** Where a non-resumable Continue flows instead of the node end (issue #1201 review: a PR-enrolling
     * cell re-enters its PR reconcile so a Continue never bypasses the enrollment). Wins over `endTarget`. */
    continueTarget?: string;
    /** A node-unique boolean the escalation publishes as `true` on Continue (`false` on Retry), so a
     * producer gate re-entered by that Continue can honour the operator's status/goal resolution. */
    continueFlagVar?: string;
    /** The emit-source var ({@link factSourceVar}) of EVERY declared emit of this node — required AND
     * non-required (a routing-only `when`-guard emit, or a declared-but-unconsumed one) — that shares
     * this escalation's flat subprocess scope. The resumed required emits are reserved regardless; this
     * reserves the REST so the generated resume-valid flag is grown collision-free against ALL of them,
     * never only the single resumed required emit (PR #876 review). */
    reservedTargets?: readonly string[];
    /** Extra explicit outputs. Any output keeps the form's completion variables task-local, so an
     * acknowledge-only alert passes one to stop its answers leaking into the node scope. */
    extraOutputs?: readonly { source: string; target: string }[];
  },
): string[] {
  const resume = opts?.resume;
  const emits = resume?.emits ?? [];
  // The node's FULL declared-emit set drives SPEC 13.3's hard cardinality rule. For a `wait` node
  // `resume.emits` already IS the declared set, so it defaults here; for an `agent`/`connector`
  // `resume.emits` is only the REQUIRED subset, so the declared set is threaded explicitly (issue #863
  // review, thread r4193902690).
  const declaredEmits = resume?.declaredEmits ?? emits;
  // The escalation form (`ESCALATION_FORM` / `GENERIC_HUMAN_FORM`) captures the operator's answer in a
  // SINGLE `value` field, so it can resume AT MOST ONE emit. With >1 required emit, one value cannot
  // satisfy multiple distinct typed facts — mapping it onto every emit-source var writes the SAME value
  // to each, corrupting all of them (and coercing one string into differently-typed facts; #863 review
  // r4180629319). So Continue-with-value is offered ONLY for a single emit; with multiple, the value
  // field is inert ("none"), the resume-valid flag is hard-`false` (#876 fail closed), and the
  // validation gate always re-parks — re-running the node ("Retry this step") stays the way to produce
  // the facts.
  //
  // The cardinality that gates this is the DECLARED-emit count, NOT the required-emit count: a node
  // declaring two facts where only one is required must STILL leave the value field inert (SPEC 13.3 —
  // "any node with multiple declared emits leaves the field inert"). Gating on `emits.length === 1`
  // (required) alone let such a node offer a value-resumable Continue that would publish the lone
  // required fact while silently dropping the sibling (issue #863 review, thread r4193902690).
  const resumableEmit = declaredEmits.length === 1 && emits.length === 1 ? emits[0] : undefined;
  const emitMode = resumableEmit !== undefined ? "typed" : "none";
  const inputs: string[] = [
    `            <zeebe:input ${attr("source", contextFeel)} target="prompt" />`,
    `            <zeebe:input ${attr("source", `=${feelStr(nodeId)}`)} target="nodeId" />`,
    `            <zeebe:input ${attr("source", `=${feelStr(emitMode)}`)} target="emitMode" />`,
  ];
  if (resumableEmit !== undefined) {
    inputs.push(
      `            <zeebe:input ${attr("source", `=${feelStr(`${resumableEmit.name} (${resumableEmit.type})`)}`)} target="emitLabel" />`,
    );
  }
  for (const di of opts?.diagnosticInputs ?? []) {
    inputs.push(`            <zeebe:input ${attr("source", di.source)} target="${di.target}" />`);
  }
  // Defect B + PR #876 review + #863 retry: the operator's captured typed value is VALIDATED on this
  // task's OWN output mapping (reading the form's `value` field), which the pinned engine evaluates
  // reliably — unlike a downstream gateway's ioMapping, whose inputs/outputs are NOT visible downstream
  // (verified engine-native). The required emit's emit-source var is bound from `value` — COERCED to
  // the fact's declared type ({@link coerceFactValueFeel}, #863) — ONLY when it is present and type-valid
  // ({@link resumeValueCondition}, #876), else null; a validity boolean flags the resume. The
  // post-escalation validation gateway routes on the SIMPLE `<resumeValidVar> = true` (a complex FEEL
  // condition on the gateway mis-evaluates — verified), re-parking an invalid resume (fail closed) so it
  // can never thread null/garbage onto the emit the subProcess output ioMapping republishes downstream.
  // On Continue (`decision != retry`) this validation gate runs; on Retry the per-escalation retry gate
  // funnels to the shared reset instead. The generic/service escalation form captures the answer in a
  // single `value` field — no `resolvedArtifact` field — so a single emit resumes from `value`,
  // validated per its fact type (artifact→resolvedArtifact, version→detail, …).
  //
  // MULTI-EMIT (PR #876 review): the form's SINGLE `value` cannot supply a distinct value per fact, so a
  // node owing more than one required emit CANNOT be resumed from it. Copying the one `value` into every
  // emit-source var would release duplicate/garbage facts downstream; instead we FAIL CLOSED — bind
  // nothing and hard-set the validity flag to `false`, so the validation gate always re-parks.
  const outputs: string[] = (opts?.extraOutputs ?? []).map((o) => `            <zeebe:output ${attr("source", o.source)} target="${o.target}" />`);
  // The resume-valid flag shares this escalation's flat engine scope with EVERY declared emit's source
  // var — not only the single resumed required emit — so it is grown collision-free against ALL of them
  // (shared with the reset via {@link escalationResumeFlagVar}). See that helper for the collision class.
  const flagVar = escalationResumeFlagVar(esc, resume, opts?.reservedTargets ?? []);
  if (resume !== undefined && resumableEmit !== undefined) {
    const fact = resumableEmit;
    const target = factSourceVar(resume.kind, fact);
    const valid = resumeValueCondition(fact, "value");
    outputs.push(
      // Bind the coerced typed value only when it passes the fail-closed validity test (so flag=true
      // always implies a non-null, correctly-typed bind — the two can never disagree).
      `            <zeebe:output ${attr("source", `=if ${valid} then ${coerceFactValueFeel(fact, "value")} else null`)} target="${target}" />`,
    );
    outputs.push(
      // The validity flag the post-escalation gateway routes on — an internal, compiler-generated
      // variable name ({@link resumeValidVar}), made collision-free against the emit-source var above
      // by construction, so it can neither collide with nor be shadowed by a declared emit.
      `            <zeebe:output ${attr("source", `=if ${valid} then true else false`)} target="${flagVar}" />`,
    );
  } else if (resume !== undefined && emits.length > 0) {
    outputs.push(
      // Fail closed: the escalation is not value-resumable (more than one required emit, OR more than
      // one DECLARED emit so the single value field is inert per SPEC 13.3) yet a required emit is owed,
      // so the resume is never valid and the validation gate always re-parks (see the comment above).
      `            <zeebe:output ${attr("source", "=false")} target="${flagVar}" />`,
    );
  }
  if (opts?.continueFlagVar !== undefined) {
    outputs.push(
      `            <zeebe:output ${attr("source", `=not(is defined(${ESCALATION_DECISION_VAR}) and ${ESCALATION_DECISION_VAR} = ${feelStr(ESCALATION_DECISION_RETRY)})`)} target="${opts.continueFlagVar}" />`,
    );
  }
  if (opts?.retryElement !== undefined) {
    outputs.push(
      // The node-unique `<el>_retryRequested` boolean the per-escalation retry gate routes on (#863),
      // derived from the node-local `decision` the operator chose on `ESCALATION_FORM`.
      `            <zeebe:output ${attr("source", `=is defined(${ESCALATION_DECISION_VAR}) and ${ESCALATION_DECISION_VAR} = ${feelStr(ESCALATION_DECISION_RETRY)}`)} target="${retryRequestedVar(opts.retryElement, opts.reservedTargets ?? [])}" />`,
    );
  }
  // The escalation user task shows the node's DESCRIPTIVE display name (issue #778 review) so a
  // timed-out / contract-broken node is legible in the explorer/inbox instead of an opaque bare id;
  // `nodeId` is still threaded as the `nodeId` input above for runtime correlation.
  const escLabel = trimmedOrEmpty(opts?.displayName) || nodeId;
  // The retry-capable `decision` select lives ONLY on the service-escalation form (`ESCALATION_FORM`).
  // A wait-gate escalation carries no `retryElement` — its resolution is "supply the awaited value and
  // continue", never "re-run the probe loop" — so it keeps the select-less generic form rather than
  // render a "Retry this step" option that would be silently ignored.
  const form = opts?.retryElement !== undefined ? ESCALATION_FORM : GENERIC_HUMAN_FORM;
  // Issue #1045: with ANY output mapping, Zeebe keeps the completion variables (the operator's form
  // answers) TASK-LOCAL — so the retry reset never saw `escalationNote`. Pass every escalation control
  // through to the node scope (ESCALATION_LOCAL_VARS is the delivery-escalation form's field set, and is
  // null-seeded node-local on the subProcess, so it never reaches the shared root).
  if (form === ESCALATION_FORM && outputs.length > 0) {
    for (const v of ESCALATION_LOCAL_VARS) outputs.push(`            <zeebe:output source="=${v}" target="${v}" />`);
  }
  const task = [
    `      <bpmn:userTask id="${esc}" name="Escalate: ${escapeXml(escLabel)}">`,
    "        <bpmn:extensionElements>",
    `          <zeebe:formDefinition formId="${form}" />`,
    "          <zeebe:userTask />",
    // Bind the canonical submitter assignee too (issue #1189): timeout / queue / contract escalations
    // must carry the run's `escalationAssignee` exactly like an explicit `human` node does.
    `          <zeebe:assignmentDefinition ${attr("candidateGroups", ESCALATION_CANDIDATE_GROUPS_FEEL)} ${attr("assignee", ESCALATION_ASSIGNEE_FEEL)} />`,
    "          <zeebe:ioMapping>",
    ...inputs,
    ...outputs,
    "          </zeebe:ioMapping>",
    "        </bpmn:extensionElements>",
    ...incoming.map((id) => `        <bpmn:incoming>${id}</bpmn:incoming>`),
    `        <bpmn:outgoing>${outgoing}</bpmn:outgoing>`,
    "      </bpmn:userTask>",
  ];
  const retryEl = opts?.retryElement;
  // The resume-validation gate re-parks an invalid Continue back onto THIS escalation task (fail
  // closed). That loop is only escapable when the operator has a way out of it — EITHER a genuinely
  // value-resumable single emit (supply the value → flag true → proceed to the node end) OR a Retry
  // gate (service nodes). A multi-emit WAIT escalation has NEITHER: the single `value` field cannot
  // supply >1 distinct fact so the flag is hard-`false` and Continue ALWAYS re-parks, and a wait gate
  // carries no `retryElement`, so there is no Retry escape. Building the gate there wedges the timed-out
  // token in an unresolvable loop (issue #863 review, thread r4198123619 — "Prevent unresolvable loops
  // for multi-emit wait nodes"). So the gate is grown ONLY when there is an escape; otherwise the
  // caller routes the escalation's return flow itself (a no-emit wait → node end; a multi-emit wait →
  // back into its probe loop, re-arming the gate so consumers are never released without facts, #878). Service nodes KEEP the fail-closed re-park — their Retry gate is the escape.
  const resumable = resume !== undefined && emits.length > 0 && (resumableEmit !== undefined || retryEl !== undefined);
  // A wait-gate escalation with no escapable resume (no `retryElement`, not resumable) has no tail — the
  // caller flows `outgoing` straight to the node end.
  if (retryEl === undefined && !resumable) return task;

  const tail: string[] = [];
  // #863 retry gate (service escalations only): the esc task's `outgoing` flows into this gate (built by
  // the caller). Retry (`decision == retry`) → the SHARED reset `${retryEl}_retry`; Continue (default) →
  // the validation gate (if resumable) else the node end. Checking Retry FIRST is essential: a Retry
  // supplies no `value`, so its resume-valid flag is false — a validation-first topology would wrongly
  // re-park a legitimate Retry.
  if (retryEl !== undefined) {
    const rg = `${esc}Rg`;
    const rr = `${esc}Rr`;
    const rc = `${esc}Rc`;
    const continueTarget = resumable ? `${esc}Vg` : (opts?.continueTarget ?? opts?.endTarget ?? `${retryEl}_end`);
    tail.push(
      `      <bpmn:exclusiveGateway id="${rg}" name="retry node?" default="${rc}">`,
      `        <bpmn:incoming>${outgoing}</bpmn:incoming>`,
      `        <bpmn:outgoing>${rr}</bpmn:outgoing>`,
      `        <bpmn:outgoing>${rc}</bpmn:outgoing>`,
      "      </bpmn:exclusiveGateway>",
      `      <bpmn:sequenceFlow id="${rr}" name="retry" sourceRef="${rg}" targetRef="${retryEl}_retry"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${retryRequestedVar(retryEl, opts?.reservedTargets ?? [])} = true</bpmn:conditionExpression></bpmn:sequenceFlow>`,
      `      <bpmn:sequenceFlow id="${rc}" name="continue" sourceRef="${rg}" targetRef="${continueTarget}" />`,
    );
  }

  // Resume-validation gate (PR #876 review): a resumable Continue no longer routes straight to the node
  // end. It flows into an exclusive gateway whose VALID branch proceeds to the node end and whose
  // DEFAULT (invalid) branch loops back onto the escalation task — so a blank/malformed `value` re-parks
  // instead of releasing a null/invalid fact downstream (fail closed on the default). The gateway is a
  // PLAIN exclusive gateway (NO ioMapping — a gateway's ioMapping is not visible downstream in the
  // pinned engine, verified): the per-emit validation already ran on the escalation task's OWN output
  // mapping (binding the emit-source var + the validity flag), so the gateway only routes on the simple
  // `<resumeValidVar> = true` boolean. For a multi-emit node the flag is hard-`false` (unresumable via
  // the single-value form), so the gate always re-parks. The gate's incoming is the retry gate's
  // `continue` flow (service escalation) or the esc task's `outgoing` (wait escalation).
  if (resumable) {
    const validTarget = opts?.validTarget;
    if (validTarget === undefined) {
      throw new Error(`escalationTaskLines(${esc}): a resumable escalation requires opts.validTarget (the node end its valid resume flows to)`);
    }
    const vg = `${esc}Vg`;
    const vok = `${esc}Vok`;
    const vbad = `${esc}Vbad`;
    const vgIncoming = retryEl !== undefined ? `${esc}Rc` : outgoing;
    tail.push(
      `      <bpmn:exclusiveGateway id="${vg}" name="resume value valid?" default="${vbad}">`,
      `        <bpmn:incoming>${vgIncoming}</bpmn:incoming>`,
      `        <bpmn:outgoing>${vok}</bpmn:outgoing>`,
      `        <bpmn:outgoing>${vbad}</bpmn:outgoing>`,
      "      </bpmn:exclusiveGateway>",
      `      <bpmn:sequenceFlow id="${vok}" name="valid" sourceRef="${vg}" targetRef="${validTarget}"><bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=${flagVar} = true</bpmn:conditionExpression></bpmn:sequenceFlow>`,
      `      <bpmn:sequenceFlow id="${vbad}" name="invalid" sourceRef="${vg}" targetRef="${esc}" />`,
    );
  }
  return [...task, ...tail];
}

/** The per-required-emit FEEL condition an escalation resume value must satisfy to bind its
 * emit-source var (PR #876 review) — the runtime mirror of `coerceFactValue` (app/deliveryHuman.ts),
 * re-expressed in FEEL so the compiled model validates WITHOUT a worker round-trip. A missing/null
 * value fails every branch (fail closed). Type-aware: a `pr` must match the `owner/repo#N` shape, a
 * `version`/`artifact` the version grammar, a `number`/`boolean` coerce, a `url` carry a scheme, a
 * `string` be non-blank.
 *
 * The pinned WASM FEEL evaluator's null semantics drive the exact shape (each verified engine-native):
 * the type-test builtins `is string(x)` / `is number(x)` / `is boolean(x)` are UNSUPPORTED — they raise
 * "cannot call a null value" (an ioMapping incident) rather than returning a boolean — so they are
 * NEVER used. Instead every value is funnelled through `string(resumeValue)` (null-safe) and validated
 * by `matches(...)`/`trim(...)`, which ARE null-safe (a non-match yields false, never an error).
 * `is defined(x)` returns NULL (not false) for an absent variable, so the presence guard is anchored
 * `= true` (null-safe). The caller binds `if cond then <value> else null` on the escalation task's OWN
 * output mapping (verified: a valid value binds it, an invalid/absent one binds null — fail closed).
 *
 * CANONICAL-GRAMMAR ALIGNMENT (PR #876 round-4 "Previously missed"): the regexes below must accept
 * exactly what the canonical contracts accept, or a timed-out node cannot resume with a value that
 * works on its normal completion path. `artifact` mirrors `coerceFactValue`'s `pkg@version` split on
 * the LAST `@` — so a SCOPED package (`@nanobpm/urban@0.54.0`) is accepted: the name segment is
 * `[^@\s]+` (no `@`/space) preceded by an OPTIONAL leading scope `@`. `pr` mirrors `parsePr`
 * (app/prParse.ts), which accepts BOTH the `owner/repo#N` shorthand AND a canonical GitHub PR URL
 * (`https://github.com/owner/repo/pull/N`, optional scheme/`www.`, optional `/files`/`?query`/
 * `#fragment` suffix) — so the `pr` branch is the disjunction of the two anchored grammars. parsePr's
 * URL regex carries the `/i` flag, so the `pr` branch folds the tested value through `lower case(...)`
 * (an engine-native, null-safe builtin) before matching its lower-case literals — otherwise a mixed-
 * case host/scheme the normal completion path accepts (`https://GitHub.com/...`, `HTTPS://...`) would be
 * rejected here, re-parking a legitimate resume (fail-closed on a value the canonical path takes). Only
 * the accept/reject test folds; the bound `value` stays verbatim.
 *
 * KNOWN FAIL-CLOSED DIVERGENCES (PR #876 round-5 escalation — ACCEPTED tradeoff, do NOT redesign the
 * completion door): these FEEL regexes are a deliberate in-engine APPROXIMATION of the canonical
 * `coerceFactValue`/`new URL()`/`Number()` parsers, which are host-side and not FEEL-expressible. A few
 * exotic-but-canonically-valid inputs are therefore rejected HERE (re-parked) even though the normal
 * completion path accepts them — safe (fail-CLOSED, never fail-open), and the escalation form's `value`
 * is a textfield so no type is erased. The known cases, accepted as rare enough not to warrant a
 * worker/host round-trip:
 *   • `number`: scientific/hex/octal/binary literals (`1e3`, `0x10`, `.5`) — `Number()` parses them,
 *     the `^-?\d+(\.\d+)?$` regex does not.
 *   • `url`: schemes WHATWG `URL` accepts without `://` (`mailto:user@example.com`, `urn:…`) — the
 *     `scheme://` guard requires the authority form.
 *   • `artifact`: a multi-`@` name whose non-final `@` is NOT a scope prefix — the single last-`@`
 *     split differs from edge cases of the canonical parser.
 * If these ever become common, the fix is to route the resume through the canonical host-side coercer
 * (a completion-door redesign) rather than widening these regexes toward fail-OPEN. */
function resumeValueCondition(fact: DeliveryFact, v: string, presentOverride?: string): string {
  // `presentOverride` lets a caller supply a FLAT null-safe presence test (`string(sel) != null`) when `v`
  // is a COMPOUND `if…then…else` selection (e.g. the human-form completion gate's `selectExpr`): the pinned
  // engine mis-evaluates `is defined(<compound if…then…else>)` — the same quirk `artifactSource` sidesteps
  // with a flat `matches(trim(string(…)))` — so the default `is defined(v)`-based presence is only safe for
  // a BARE variable name (the escalation resume `value`). Every per-type grammar arm below reads `v` only
  // through null-safe `string()`/`matches()`/`trim()` wrappers, so a flat presence override keeps the whole
  // condition engine-safe over a compound selection.
  const present = presentOverride ?? `((is defined(${v})) = true and (${v} != null))`;
  const s = `string(${v})`;
  switch (fact.type) {
    case "string":
      return `${present} and trim(${s}) != ""`;
    case "number":
      // Share the coercion's `number(trim(string(...)))` input ({@link normalizedBoolNumberFeel} folds an
      // extra harmless lower-case over the digits): gate and bind normalize identically (#863 r4194186383).
      return `${present} and (matches(${normalizedBoolNumberFeel(v)}, "^-?\\\\d+(\\\\.\\\\d+)?$") = true)`;
    case "boolean":
      // SAME normalization as the typed bind ({@link coerceFactValueFeel} → {@link normalizedBoolNumberFeel}),
      // so this gate accepts exactly the texts the coercion publishes correctly — `" true "`/`"TRUE"` are
      // accepted here AND bound as a real boolean, never accepted-then-mis-published (#863 r4194186383).
      return `${present} and (${normalizedBoolNumberFeel(v)} = "true" or ${normalizedBoolNumberFeel(v)} = "false")`;
    case "version":
      return `${present} and (matches(trim(${s}), "^v?\\\\d[\\\\w.+-]*$") = true)`;
    case "artifact":
      return `${present} and (matches(trim(${s}), "^@?[^@\\\\s]+@v?\\\\d[\\\\w.+-]*$") = true)`;
    case "url":
      return `${present} and (matches(trim(${s}), "^[A-Za-z][A-Za-z0-9+.-]*://") = true)`;
    case "pr":
      // Case-INSENSITIVE like the canonical parsePr (`/i`): fold the tested value to lower case so the
      // lower-case host/scheme literals below match a mixed-case input the normal path accepts.
      return `${present} and (matches(lower case(trim(${s})), "^(([^/#]+/[^/#]+)#(\\\\d+)|((https?://)?(www\\\\.)?github\\\\.com/[^/]+/[^/]+/pull/\\\\d+([/?#].*)?))$") = true)`;
    default:
      return assertNever(fact.type, "resumeValueCondition");
  }
}

/** Build the FEEL context line seeded onto an escalation task's read-only prompt field (issue #499).
 * The node id + descriptor (job type / connector target / "readiness gate") are baked as compile-time
 * literals; the elapsed SLA is read from the node body's runtime `timeoutVar` (`nodeTimeout` for a
 * bounded service node, `probeTimeout` for a `wait` gate). `tail` closes the sentence per kind. */
function escalationContextFeel(nodeId: string, descriptor: string, timeoutVar: string, tail: string): string {
  const head = feelStr(`Node ${nodeId} (${descriptor}) exceeded its SLA (`);
  return `=${head} + string(${timeoutVar}) + ${feelStr(`)${tail}`)}`;
}

/** The escalation context line for a `wait` gate (issue #514 Defect A). Extends the base #499 line with
 * the probe's RUNTIME last `detail` and its observed-candidate summary (`observed`), so a human/agent
 * reading the (read-only) prompt can immediately tell a genuine "not published yet" from a transient
 * false-negative — without hunting for the internal variables. Both are folded in defensively (an
 * as-yet-unset var renders "—", never a FEEL error). */
function waitEscalationContextFeel(nodeId: string, rearmEmits: readonly DeliveryFact[] = []): string {
  const base = escalationContextFeel(
    nodeId,
    "readiness gate",
    "probeTimeout",
    " before its ReadinessProbe went green — decide how to proceed.",
  );
  const lastProbe = `(if (is defined(detail)) then string(detail) else "—")`;
  const observed = `(if (is defined(observed)) then string(observed) else "—")`;
  // Issue #878: a multi-emit wait's Continue re-arms the gate (fail closed) — say so, so the operator
  // is never promised an advance the topology cannot take.
  const rearm =
    rearmEmits.length > 1
      ? ` + " To resolve: Continue RE-ARMS this gate (re-probes for a fresh timeout) and does NOT advance — its ${rearmEmits
          .map((e) => `'${e.name}'`)
          .join("/")} facts can only be captured by a ready probe. To give up, cancel the run."`
      : "";
  return `${base} + " Last probe: " + ${lastProbe} + ". Observed: " + ${observed} + "."${rearm}`;
}

/** A plain `<bpmn:sequenceFlow>` (6-space indented). */
function flow(id: string, source: string, target: string): string {
  return `      <bpmn:sequenceFlow id="${id}" sourceRef="${source}" targetRef="${target}" />`;
}

/** Render a human-readable mermaid `flowchart` of the resolved graph — one box per node labelled with
 * the SAME descriptive {@link nodeDisplay} name the compiled BPMN uses (issue #778: one display source,
 * no `kind: id` drift between the diagram and the deployed model), one arrow per edge (labelled with the
 * referenced fact when qualified). Deterministic (nodes/edges already sorted). */
function renderMermaid(
  graph: DeliveryGraph,
  wirings: readonly NodeWiring[],
  edges: readonly ResolvedDeliveryEdge[],
  elementById: ReadonlyMap<string, string>,
): string {
  const lines: string[] = ["flowchart TD"];
  if (graph.name !== undefined) lines.push(`  %% ${escapeMermaid(graph.name)}`);
  for (const w of wirings) {
    lines.push(`  ${w.element}["${escapeMermaid(nodeDisplay(w.node).name)}"]`);
  }
  for (const edge of edges) {
    const from = mustGet(elementById, edge.fromNode);
    const to = mustGet(elementById, edge.to);
    // Label a guarded edge with its predicate (`fact == value`) and a default with `default` (S7), a
    // fact-qualified edge with the fact name, else an unlabelled arrow.
    let label: string | undefined;
    if (edge.when !== undefined && edge.default !== true) {
      const guardFact = edge.when.includes(".") ? edge.when.slice(edge.when.lastIndexOf(".") + 1) : edge.when;
      label = `${guardFact} == ${feelLiteral(edge.equals)}`;
    } else if (edge.default === true) {
      label = "default";
    } else if (edge.fromFact !== undefined) {
      label = edge.fromFact;
    }
    if (label !== undefined) {
      lines.push(`  ${from} -- "${escapeMermaid(label)}" --> ${to}`);
    } else {
      lines.push(`  ${from} --> ${to}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
