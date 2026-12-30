// app/deliveryGraphProgress.ts — per-node progress of a RUNNING delivery graph (issue #1055).
//
// `GET /app/api/delivery-graph/runs/{runKey}` (`d8ctl nwf graph progress <runKey>`) answers "which gates
// are satisfied, which node is active, which PR did an agent bind" for a dispatched run, instead of the
// bare `status: running` the status endpoint shows.
//
// DERIVED, NOT STORED (no drift surface): nothing here is persisted. The node → compiled-element map is
// re-derived from the run's dispatched graph (the `delivery_graph_proposals` row keyed by the run's
// content `digest`, recompiled by the ONE `compileDeliveryGraphSemantic` compiler), and every per-node
// state is read from ENGINE TRUTH at request time:
//   • element instances of the run's process instance — each graph node is ONE inlined subProcess whose
//     id is the node's compiled `element` (`n0`, `n1`, …); its inner elements are `<element>_*` or the
//     human/escalation user tasks `delivery-human-task__<element>[__esc|__contract]`;
//   • open user tasks — a parked escalation / contract-repair twin, or a human node's own task;
//   • incidents — a node with an active incident on any of its elements is `failed`;
//   • variables — a node's bound facts are the flat `<element>_<fact>` run-root variables the compiler's
//     output mapping publishes, and a wait's last probe result is the `ready`/`detail`/`observed` the
//     `pr.readiness-probe` worker wrote into the probe loop's scope.
// The pure {@link deriveNodeProgress} folds those reads into the per-node view so it unit-tests without
// an engine; {@link loadDeliveryGraphProgress} does the reads.

import type { AppApi } from "@nanobpm/urban";
import type { DeliveryGraph, DeliveryGraphNodeProgress, DeliveryGraphRunProgress } from "../nano-generated/api-io.d.ts";
import { isConvergeTarget } from "./convergeTargets.ts";
import { type BoundFact, resolveConvergePr } from "./deliveryConnector.ts";
import { AGENT_SKIPPED_STATUS, AGENT_WORK_SLA_PROCESS_ID, agentStatusVar, CONVERGE_CELL_PROCESS_ID, compileDeliveryGraphSemantic, DELIVERY_CONNECTOR_PROCESS_ID, ISSUE_CLAIM_GATE_PROCESS_ID, LOCK_DRAIN_GATE_PROCESS_ID, WAIT_PROBE_PROCESS_ID } from "./deliveryGraphCompiler.ts";
import { deliveryGraphProposals } from "./deliveryGraphProposals.ts";
import { type DeliveryGraphRun, deliveryGraphRuns } from "./deliveryGraphRun.ts";
import { DELIVERY_HUMAN_PROCESS_ID, deliveryHumanNodeTaskId } from "./deliveryHuman.ts";
import { fetchFullVariableValue } from "./engineVariable.ts";
import { parsePr } from "./prParse.ts";
import { DEFAULT_PROBE_POLL_EVERY } from "./readiness.ts";
import { isoDurationToMs } from "./reviewWait.ts";

/** A node's derived lifecycle state. */
export type DeliveryNodeState = DeliveryGraphNodeProgress["state"];

/** One element instance as the engine reports it (the subset this projection reads). */
export interface ElementInstanceFact {
  elementId: string;
  elementInstanceKey: string;
  state: "ACTIVE" | "COMPLETED" | "TERMINATED";
  /** When the instance started / ended (ISO 8601); absent when the engine does not serve it. */
  startDate?: string;
  endDate?: string;
}
/** One variable as the engine reports it (value is serialized JSON). */
export interface VariableFact {
  name: string;
  value: string;
  scopeKey: string;
  /** The engine clipped `value` to a preview — it is NOT the complete value and must not be parsed as one. */
  isTruncated?: boolean;
  /** The engine's key for this variable — what a full-value fetch (`GET /variables/{variableKey}`) addresses. */
  variableKey?: string;
}
/** One open user task (the subset this projection reads). */
export interface UserTaskFact {
  userTaskKey: string;
  elementId?: string;
}
/** One active incident (the subset this projection reads). */
export interface IncidentFact {
  incidentKey: string;
  elementId?: string;
  errorType?: string;
  errorMessage?: string;
}
/** A resolved graph node: author id, kind, compiled element id and declared emitted fact names. */
export interface ResolvedNodeRef {
  id: string;
  kind: DeliveryNodeProgress["kind"];
  element: string;
  emits: { name: string; type?: string }[];
  dependsOn: string[];
}

/** The per-node / per-run progress shapes are the OpenAPI contract's (`openapi.yaml`
 * `DeliveryGraphNodeProgress` / `DeliveryGraphRunProgress`) — derived, never re-declared here. */
export type DeliveryNodeProgress = DeliveryGraphNodeProgress;
export type { DeliveryGraphRunProgress };

type DeliveryNodeEscalation = NonNullable<DeliveryNodeProgress["escalation"]>;
type DeliveryNodeIncident = NonNullable<DeliveryNodeProgress["incident"]>;
type DeliveryNodeProbe = NonNullable<DeliveryNodeProgress["lastProbe"]>;

/** Which compiled node element owns a BPMN element id, given the set of node elements. */
export function owningNodeElement(elementId: string, nodeElements: ReadonlySet<string>): string | null {
  if (nodeElements.has(elementId)) return elementId;
  const HUMAN = "delivery-human-task__";
  if (elementId.startsWith(HUMAN)) {
    const rest = elementId.slice(HUMAN.length);
    const cut = rest.indexOf("__");
    const el = cut === -1 ? rest : rest.slice(0, cut);
    return nodeElements.has(el) ? el : null;
  }
  const us = elementId.indexOf("_");
  if (us > 0) {
    const prefix = elementId.slice(0, us);
    if (nodeElements.has(prefix)) return prefix;
  }
  return null;
}

/** A numeric engine key as a bigint for ordering; null when it is not a decimal key. */
function keyOrder(key: string): bigint | null {
  return /^\d+$/.test(key) ? BigInt(key) : null;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const PR_FACT_NAMES: readonly string[] = ["pr", "prUrl", "pullRequest"];

/** An `owner/repo#N` PR key from a bound fact value (a key string, a GitHub PR URL, or `{ key|url }`). */
export function prKeyOf(value: unknown): string | null {
  if (typeof value === "string") {
    const pr = parsePr(value);
    return pr ? pr.prKey : null;
  }
  if (value !== null && typeof value === "object") {
    for (const k of ["key", "prKey", "url", "html_url"]) {
      const v: unknown = Reflect.get(value, k);
      const key = prKeyOf(v);
      if (key) return key;
    }
  }
  return null;
}

/** Fold the engine reads into the per-node progress view. Pure. */
export function deriveNodeProgress(input: {
  nodes: readonly ResolvedNodeRef[];
  elements: readonly ElementInstanceFact[];
  variables: readonly VariableFact[];
  userTasks: readonly UserTaskFact[];
  incidents: readonly IncidentFact[];
  processInstanceKey: string;
  /** Per-wait-node cadence from the run seed; `undefined` = the seed is unavailable (cadence unknown). */
  pollEveryByNode?: Readonly<Record<string, string>>;
  /** Wait nodes whose seeded cadence is the runner's default (no per-node or dispatch override). */
  pollEveryDefaultedNodes?: ReadonlySet<string>;
  /** The run's process instance ended (COMPLETED/TERMINATED): unreached nodes are `skipped`, not `pending`. */
  instanceEnded?: boolean;
}): DeliveryNodeProgress[] {
  const nodeElements = new Set(input.nodes.map((n) => n.element));
  // A truncated row is only a clipped preview: parsing it would surface malformed/partial progress, so it
  // is treated exactly like an absent variable (fail closed to "unknown") everywhere below.
  const variables = input.variables.filter((v) => v.isTruncated !== true);
  const rootVars = new Map<string, string>();
  for (const v of variables) if (v.scopeKey === input.processInstanceKey) rootVars.set(v.name, v.value);
  const varsByScope = new Map<string, Map<string, string>>();
  for (const v of variables) {
    const m = varsByScope.get(v.scopeKey) ?? new Map<string, string>();
    m.set(v.name, v.value);
    varsByScope.set(v.scopeKey, m);
  }

  return input.nodes.map((node) => {
    const own = input.elements.filter((e) => owningNodeElement(e.elementId, nodeElements) === node.element);
    const body = own.filter((e) => e.elementId === node.element);
    const activeElements = [...new Set(own.filter((e) => e.state === "ACTIVE" && e.elementId !== node.element).map((e) => e.elementId))].sort();

    const escTask = input.userTasks.find((t) => t.elementId !== undefined && owningNodeElement(t.elementId, nodeElements) === node.element);
    let escalation: DeliveryNodeEscalation | null = null;
    if (escTask?.elementId) {
      // `…__esc` (service-node twin) and `…__esc__wait` (a wait gate's timeout twin) are both timeouts;
      // `<el>_lockDrain` (a repo-lock drain timeout, issue #1362) is one too; `…__esc__queue` is the non-cancelling queue-wait capacity alert (issue #1020).
      const reason = escTask.elementId.endsWith("__esc__queue") ? "capacity" : escTask.elementId.endsWith("__esc") || escTask.elementId.endsWith("__esc__wait") || escTask.elementId.endsWith("_lockDrain") ? "timeout" : escTask.elementId.endsWith("__contract") ? "contract" : "human";
      escalation = { userTaskKey: escTask.userTaskKey, elementId: escTask.elementId, reason };
    }
    const inc = input.incidents.find((i) => i.elementId !== undefined && owningNodeElement(i.elementId, nodeElements) === node.element);
    const incident: DeliveryNodeIncident | null = inc
      ? { incidentKey: inc.incidentKey, elementId: inc.elementId ?? null, errorType: inc.errorType ?? null, errorMessage: inc.errorMessage ?? null }
      : null;

    const boundFacts: Record<string, unknown> = {};
    for (const fact of node.emits) {
      const raw = rootVars.get(`${node.element}_${fact.name}`);
      if (raw === undefined) continue;
      const value = parseJson(raw);
      if (value !== null) Object.defineProperty(boundFacts, fact.name, { value, enumerable: true, writable: true, configurable: true });
    }

    let lastProbe: DeliveryNodeProbe | null = null;
    // PR #1302 review: the TYPED skip signal the probe publishes; the `detail` string is diagnostic only.
    let waitSkipped = false;
    if (node.kind === "wait") {
      // Read the probe result (`ready`/`detail`/`observed`) only from a scope this node OWNS: a
      // probeLoop scope, then the node's own element scope. A run-ROOT `ready` carries no producer
      // provenance — it may be a previous (now completed) wait's result — so attributing it to this
      // node would be a guess; report null instead.
      // After the boundary timer cancels the loop, the `_lastAttempt` probe runs outside it and its
      // result lands in the node's element scope — once that final attempt COMPLETED it is newer than
      // any (cancelled) loop iteration, so the node scope then wins.
      // PR #1839 review: a timed-out wait re-armed by Continue starts a NEW probe-loop generation; a final
      // attempt older than the newest loop belongs to a previous generation and must not mask the new polls.
      // Generations are ordered by element-instance key (the engine allocates them monotonically).
      let newestLoop: bigint | null = null;
      for (const e of own) {
        if (e.elementId !== `${node.element}_probeLoop`) continue;
        const k = keyOrder(e.elementInstanceKey);
        if (k !== null && (newestLoop === null || k > newestLoop)) newestLoop = k;
      }
      const currentAttempts = own.filter((e) => {
        if (e.elementId !== `${node.element}_lastAttempt`) return false;
        const k = keyOrder(e.elementInstanceKey);
        return newestLoop === null || (k !== null && k > newestLoop);
      });
      const finalDone = currentAttempts.some((e) => e.state === "COMPLETED");
      // The wait TIMED OUT once its boundary fired (the current generation's `_lastAttempt` probe was
      // entered) or its timeout escalation twin is parked (issue #1080).
      const timedOut = currentAttempts.length > 0 || escalation?.reason === "timeout";
      const scopes: { id: string; scope: Map<string, string> }[] = [];
      // Issue #1812: in a called `wait-probe` child the final attempt's result is read from its own
      // (re-scoped) `<el>_lastAttempt` instance, ahead of the node scope.
      for (const id of finalDone ? [`${node.element}_lastAttempt`, node.element, `${node.element}_probeLoop`] : [`${node.element}_probeLoop`, node.element]) {
        // A wait has ONE probeLoop instance (polls loop inside it, overwriting its seeded `ready`); if the
        // node was ever re-entered, the newest instance wins — chosen by element-instance key, which the
        // engine allocates monotonically, never by the engine's (unspecified) result order.
        let newest: { key: bigint; scope: Map<string, string> } | null = null;
        for (const e of own) {
          if (e.elementId !== id) continue;
          if (id === `${node.element}_lastAttempt` && !currentAttempts.includes(e)) continue;
          const scope = varsByScope.get(e.elementInstanceKey);
          const key = keyOrder(e.elementInstanceKey);
          if (scope?.has("ready") !== true || key === null) continue;
          if (newest === null || key > newest.key) newest = { key, scope };
        }
        if (newest) scopes.push({ id, scope: newest.scope });
      }
      const picked = scopes[0];
      if (picked !== undefined) {
        const scope = picked.scope;
        // Only the COMPLETED final attempt's node-scope result is post-timeout; anything else read after
        // the timeout is the last pre-timeout poll and must not read as current.
        const preTimeout = timedOut && !(finalDone && (picked.id === node.element || picked.id === `${node.element}_lastAttempt`));
        const ready = parseJson(scope.get("ready") ?? "null");
        const detail = parseJson(scope.get("detail") ?? "null");
        waitSkipped = parseJson(scope.get("waitSkipped") ?? "null") === true;
        lastProbe = {
          ready: typeof ready === "boolean" ? ready : null,
          detail: typeof detail === "string" ? detail : detail === null ? null : JSON.stringify(detail),
          observed: scope.has("observed") ? parseJson(scope.get("observed") ?? "null") || null : null,
          ...(preTimeout ? { preTimeout: true } : {}),
        };
      }
    }

    const childRunKeys: string[] = [];
    if (node.kind === "agent" || node.kind === "connector") {
      // Only PR-typed (or PR-named) emitted facts can name a child PR run — an issue reference like
      // `o/r#5` emitted as a plain string must NOT be misreported as a child PR.
      const candidates: unknown[] = node.emits
        .filter((e) => e.type === "pr" || PR_FACT_NAMES.includes(e.name))
        .flatMap((e) => (Object.hasOwn(boundFacts, e.name) ? [Reflect.get(boundFacts, e.name)] : []));
      for (const fact of ["pr", "prUrl"]) {
        const raw = rootVars.get(`${node.element}_${fact}`);
        if (raw !== undefined) candidates.push(parseJson(raw));
      }
      if (node.kind === "agent") {
        // Agent PR results are node-LOCAL (AGENT_RESULT_LOCAL_VARS): the root `<element>_pr` exists only for
        // a declared emit and only after the subProcess completes, so also read the node's own scopes —
        // covering a no-emits agent and an emitting agent still parked (e.g. in enrollment).
        for (const e of own) {
          const scope = varsByScope.get(e.elementInstanceKey);
          if (!scope) continue;
          for (const name of ["pr", "prUrl", "pullRequest"]) {
            const raw = scope.get(name);
            if (raw !== undefined) candidates.push(parseJson(raw));
          }
        }
      }
      if (node.kind === "connector") {
        // A converge connector with no declared emits enrolls the PR it resolves from its own task-local
        // `payload`/`boundFacts` inputs — derive the key through the SAME canonical resolver the worker uses.
        for (const e of own) {
          const scope = varsByScope.get(e.elementInstanceKey);
          const target = parseJson(scope?.get("target") ?? "null");
          if (!scope || typeof target !== "string" || !isConvergeTarget(target.trim())) continue;
          const payload = parseJson(scope.get("payload") ?? "null");
          const facts = parseJson(scope.get("boundFacts") ?? "null");
          const payloadPr = payload !== null && typeof payload === "object" ? Reflect.get(payload, "pr") : undefined;
          const bound: BoundFact[] = Array.isArray(facts) ? facts : [];
          candidates.push(resolveConvergePr(payloadPr, bound));
        }
      }
      for (const c of candidates) {
        const key = prKeyOf(c);
        if (key && !childRunKeys.includes(key)) childRunKeys.push(key);
      }
    }

    // Issue #1028: a node that COMPLETED as a no-op because its producer skipped (an agent reporting
    // `status: "skipped"`, a converge connector with no PR to enroll, a wait with no target) shows as
    // `skipped`, not `satisfied`.
    const completedAsSkipped = (): boolean => {
      if (node.kind === "agent") return parseJson(rootVars.get(agentStatusVar(node.element)) ?? "null") === AGENT_SKIPPED_STATUS;
      if (node.kind === "wait") return waitSkipped;
      if (node.kind === "connector") {
        return own.some((e) => parseJson(varsByScope.get(e.elementInstanceKey)?.get("connectorOutcome") ?? "null") === "skipped");
      }
      return false;
    };
    let state: DeliveryNodeState;
    if (incident) state = "failed";
    else if (escalation && escalation.reason !== "human") state = "escalated";
    else if (body.some((e) => e.state === "ACTIVE")) state = "active";
    else if (body.some((e) => e.state === "COMPLETED")) state = completedAsSkipped() ? "skipped" : "satisfied";
    else if (body.some((e) => e.state === "TERMINATED")) state = "skipped";
    else state = input.instanceEnded ? "skipped" : "pending";

    return {
      id: node.id,
      kind: node.kind,
      element: node.element,
      state,
      ...nodeTimes(body),
      dependsOn: [...node.dependsOn],
      activeElements: state === "active" || state === "escalated" || state === "failed" ? activeElements : [],
      boundFacts,
      lastProbe,
      ...pollCadence(node, input.pollEveryByNode, input.pollEveryDefaultedNodes),
      nextPollAt: node.kind === "wait" ? nextPollAt(own, node.element, varsByScope) : null,
      childRunKeys,
      escalation,
      incident,
    };
  });
}

/** When the node started and finished (issue #1065): the dates of the body instance its state is read from
 * (ACTIVE, else COMPLETED, else TERMINATED; the newest of those). `null` = not started / not finished, or
 * the engine does not serve element-instance dates. */
function nodeTimes(body: readonly ElementInstanceFact[]): Pick<DeliveryNodeProgress, "startedAt" | "finishedAt"> {
  for (const state of ["ACTIVE", "COMPLETED", "TERMINATED"] as const) {
    const e = body.filter((b) => b.state === state).sort(byKeyDesc)[0];
    if (e) return { startedAt: e.startDate ?? null, finishedAt: e.endDate ?? null };
  }
  return { startedAt: null, finishedAt: null };
}

/** When a parked wait polls next (issue #1065): the last probe time plus the CURRENT (backed-off, #1808)
 * cadence. The poll wait is entered the moment a probe finishes, so its start IS the last probe time.
 * `null` while a probe is running, once the loop ended, or when either half is unknown. */
function nextPollAt(own: readonly ElementInstanceFact[], element: string, varsByScope: ReadonlyMap<string, ReadonlyMap<string, string>>): string | null {
  const poll = own.filter((e) => e.elementId === `${element}_waitPoll` && e.state === "ACTIVE").sort(byKeyDesc)[0];
  if (poll?.startDate === undefined) return null;
  const every = parseJson(varsByScope.get(poll.elementInstanceKey)?.get("probePollEvery") ?? "null");
  const lastProbeAt = Date.parse(poll.startDate);
  const everyMs = typeof every === "string" ? isoDurationToMs(every, "") : 0;
  return Number.isNaN(lastProbeAt) || everyMs <= 0 ? null : new Date(lastProbeAt + everyMs).toISOString();
}

/** A wait node's poll cadence (issue #1080): the seeded one — flagged `pollEveryDefaulted` when the seed
 * records it as the runner's default — else, for a seed that lacks the node, the compiler's default.
 * An unavailable seed (`byNode` undefined) leaves the cadence unknown (`null`, no flag). Non-wait
 * nodes have none. */
function pollCadence(
  node: ResolvedNodeRef,
  byNode: Readonly<Record<string, string>> | undefined,
  defaulted: ReadonlySet<string> | undefined,
): Pick<DeliveryNodeProgress, "pollEvery" | "pollEveryDefaulted"> {
  if (node.kind !== "wait" || byNode === undefined) return { pollEvery: null };
  const configured = Object.hasOwn(byNode, node.id) ? byNode[node.id] : undefined;
  if (!configured) return { pollEvery: DEFAULT_PROBE_POLL_EVERY, pollEveryDefaulted: true };
  return defaulted?.has(node.id) ? { pollEvery: configured, pollEveryDefaulted: true } : { pollEvery: configured };
}

/** Render the graph's mermaid diagram annotated with per-node state classes. */
export function renderProgressMermaid(diagram: string, nodes: readonly DeliveryNodeProgress[]): string {
  const lines = [diagram.trimEnd()];
  lines.push(
    "  classDef pending fill:#eee,stroke:#999",
    "  classDef active fill:#cde4ff,stroke:#2563eb",
    "  classDef satisfied fill:#d1fadf,stroke:#16a34a",
    "  classDef escalated fill:#fff3c4,stroke:#d97706",
    "  classDef skipped fill:#f4f4f5,stroke:#a1a1aa,stroke-dasharray:4",
    "  classDef failed fill:#fee2e2,stroke:#dc2626",
  );
  for (const n of nodes) lines.push(`  class ${n.element} ${n.state}`);
  return `${lines.join("\n")}\n`;
}

/** The per-wait-node poll cadence (and which of those the runner defaulted), read from the run-root
 * `nodeInputs` seed. `undefined` when the seed is unavailable or unparseable — cadence unknown. */
export function pollEveryFromSeed(
  raw: string | undefined,
  nodes: readonly ResolvedNodeRef[],
): { byNode: Record<string, string>; defaulted: Set<string> } | undefined {
  const out: Record<string, string> = {};
  const defaulted = new Set<string>();
  if (raw === undefined) return undefined;
  const seed = parseJson(raw);
  if (seed === null || typeof seed !== "object") return undefined;
  for (const n of nodes) {
    if (n.kind !== "wait") continue;
    const entry: unknown = Reflect.get(seed, n.element) ?? Reflect.get(seed, n.id);
    if (entry !== null && typeof entry === "object") {
      const every: unknown = Reflect.get(entry, "probePollEvery");
      if (typeof every === "string" && every !== "") {
        Object.defineProperty(out, n.id, { value: every, enumerable: true, writable: true, configurable: true });
        if (Reflect.get(entry, "probePollEveryDefaulted") === true) defaulted.add(n.id);
      }
    }
  }
  return { byNode: out, defaulted };
}

/** Load a run's per-node progress from the run row, its dispatched graph and engine truth. Null when no
 * run has that key. */
export async function loadDeliveryGraphProgress(
  app: Pick<AppApi, "data" | "engine">,
  runKey: string,
): Promise<DeliveryGraphRunProgress | null> {
  const run: DeliveryGraphRun | undefined = await deliveryGraphRuns(app.data).get(runKey);
  if (!run) return null;
  const base: DeliveryGraphRunProgress = {
    runKey: run.run_key,
    title: run.title,
    status: run.status,
    phase: run.phase,
    digest: run.digest,
    processInstanceKey: run.process_key,
    instanceState: null,
    nodes: [],
    mermaid: null,
    note: null,
    truncated: false,
  };
  const proposal = await deliveryGraphProposals(app.data).get(run.digest);
  if (!proposal) return { ...base, note: `the dispatched graph for digest ${run.digest} is no longer stored, so per-node progress cannot be derived` };
  // The stored graph passed `validateDeliveryGraph` at stage time, so it is a well-formed DeliveryGraph.
  const graph: DeliveryGraph = JSON.parse(proposal.graph);
  const compiled = await compileDeliveryGraphSemantic(graph);
  if (!compiled.ok) return { ...base, note: "the dispatched graph no longer compiles under this version, so per-node progress cannot be derived" };
  const nodes: ResolvedNodeRef[] = compiled.resolved.nodes.map((n) => ({
    id: n.id,
    kind: n.kind,
    element: n.element,
    emits: (n.emits ?? []).map((e) => ({ name: e.name, type: e.type })),
    dependsOn: n.dependsOn ?? [],
  }));
  const pik = run.process_key;
  if (!pik) {
    const pending = deriveNodeProgress({ nodes, elements: [], variables: [], userTasks: [], incidents: [], processInstanceKey: "" });
    return { ...base, nodes: pending, mermaid: renderProgressMermaid(compiled.diagram, pending) };
  }
  const read = await readEngineFacts(app.engine, pik, nodes, (k) => fetchFullVariableValue(k));
  const { instances, elements, variables, userTasks, incidents } = read;
  const instanceState = instances[0]?.state ?? null;
  const nodeInputsVar = variables.find((v) => v.scopeKey === pik && v.name === "nodeInputs");
  // A truncated seed is a clipped preview: leave cadences unknown rather than parse partial JSON.
  const nodeInputs = nodeInputsVar?.isTruncated ? undefined : nodeInputsVar?.value;
  const cadence = pollEveryFromSeed(nodeInputs, nodes);
  const progress = deriveNodeProgress({
    nodes,
    elements,
    variables,
    userTasks,
    incidents,
    processInstanceKey: pik,
    pollEveryByNode: cadence?.byNode,
    pollEveryDefaultedNodes: cadence?.defaulted,
    instanceEnded: instanceState !== null && instanceState !== "ACTIVE",
  });
  return { ...base, instanceState, nodes: progress, mermaid: renderProgressMermaid(compiled.diagram, progress), truncated: read.truncated };
}

/**
 * The page size the engine's search endpoints answer with when no page is requested. The urban
 * `EngineClient` sends no `page`/`searchAfter` and drops `page.totalItems`, so any single search returns
 * at most ONE page. Instead of paginating, every read below is NARROWED — exact root-variable names,
 * node-owned scope keys, element ids, or the ACTIVE state — so it stays well under a page in practice,
 * and any read that still comes back with a full page sets `truncated: true` rather than silently
 * dropping facts. A wait's last probe never depends on the page: each poll overwrites the result in the
 * node's single probeLoop scope, which is found (its ACTIVE instance first) and read by key.
 */
export const ENGINE_SEARCH_PAGE = 100;

/** The calling node of a claim-gate child, from its `featureKey` (the step's node-qualified lock key
 *  `<graphRunKey>:<element>:lock`, possibly JSON-encoded): the element when it is one of `claiming`, else
 *  null. A single active claiming node is the fallback when the key is unreadable. */
export function claimGateNodeElement(featureKey: unknown, claiming: ReadonlySet<string>): string | null {
  let key = typeof featureKey === "string" ? featureKey : "";
  try {
    const parsed: unknown = JSON.parse(key);
    if (typeof parsed === "string") key = parsed;
  } catch {
    // a raw (non-JSON) string value
  }
  const m = /:([^:]+):lock$/.exec(key);
  if (m?.[1] !== undefined) return claiming.has(m[1]) ? m[1] : null;
  return claiming.size === 1 ? [...claiming][0] ?? null : null;
}

/** At most this many engine searches are in flight at once for one progress request. */
export const ENGINE_MAX_IN_FLIGHT = 8;
/**
 * Hard cap on the engine searches ONE progress request may issue. The engine's search filters take a
 * single `scopeKey`/`elementId` (no list selector — `VariableFilter`/`ElementInstanceFilter` in
 * `@nanobpm/urban`), so reads cannot be batched; instead the total is bounded and, once exhausted,
 * every further read answers empty and the result is flagged `truncated: true`.
 */
export const ENGINE_MAX_CALLS = 200;
/** Budget ceiling for the OPTIONAL per-node root fact reads: the rest stays reserved for the per-node reads after them. */
export const ENGINE_ROOT_VARS_CEILING = ENGINE_MAX_CALLS - 50;
/** Per-type budget for task-bearing child instances (claim / lock-drain / human), each costing
 * {@link CHILD_READS} calls (attribution, task, incident), read {@link CHILD_BATCH} at a time (PR #1981 review). */
export const CHILD_TYPE_BUDGET = 30;
const CHILD_READS = 3;
const CHILD_BATCH = 4;

/** Inner elements of an agent/connector node whose scopes hold its node-local PR result / converge inputs. */
const PR_SCOPE_SUFFIXES = ["_work", "_task"] as const;

/** Descending engine-key order (keys are allocated monotonically; compared as BigInt, never as strings). */
/** Issue #1812: the shared `wait-probe` cell's element ids → the caller node's `<el>` suffix, so a called
 * child's loop/poll/last-attempt project exactly as the formerly-inlined `<el>_probeLoop`/`_task`/
 * `_waitPoll`/`_lastAttempt` did. Elements not listed (start/end/boundary/gateway) are not projected. */
/** The probe-result variables a `wait-probe` child's last attempt writes to its ROOT (its `probe-loop`
 * seeds/outputs in `resources/processes/wait-probe.bpmn`), read by exact name. */
export const WAIT_PROBE_RESULT_VARS: readonly string[] = [
  "ready", "detail", "observed", "waitSkipped", "resolvedArtifact", "mergedSha", "prCount", "releasedTag", "closingPr",
];
export const WAIT_PROBE_ELEMENT_SUFFIX: Readonly<Record<string, string>> = {
  "probe-loop": "_probeLoop",
  probe: "_task",
  "wait-poll": "_waitPoll",
  // Issue #1808: the poll timer races a wake message, so a parked loop's token sits on this gateway.
  "wait-poll-or-wake": "_waitPoll",
  "probe-last-attempt": "_lastAttempt",
};

/** The wait node a `wait-probe` child belongs to: its root `nodeElement` variable (a JSON string, as the
 * engine reports it) when it names one of this graph's wait elements; else null (never guessed). */
export function waitProbeNodeElement(nodeElement: unknown, waitEls: ReadonlySet<string>): string | null {
  if (typeof nodeElement !== "string") return null;
  let v: unknown = nodeElement;
  try {
    v = JSON.parse(nodeElement);
  } catch {
    // a raw (unquoted) value — use it verbatim
  }
  return typeof v === "string" && waitEls.has(v) ? v : null;
}

function byKeyDesc(a: ElementInstanceFact, b: ElementInstanceFact): number {
  return compareKeysDesc(a.elementInstanceKey, b.elementInstanceKey);
}

/** Newest-first by numeric engine key; an unparseable key sorts last. */
function compareKeysDesc(a: string, b: string): number {
  const ka = keyOrder(a);
  const kb = keyOrder(b);
  if (ka === null || kb === null) return ka === null ? (kb === null ? 0 : 1) : -1;
  return ka > kb ? -1 : ka < kb ? 1 : 0;
}

/**
 * A concurrency limiter (at most `maxInFlight` reads at once) with a total-call budget (`maxCalls`;
 * past it a read is skipped, returns `[]`, and `onCap` fires). A finishing read hands its slot
 * straight to the next waiter (inFlight unchanged), so a caller arriving between the wake-up and the
 * waiter's resume cannot steal the slot and push concurrency past the cap.
 */
export function createReadLimiter(maxInFlight: number, maxCalls: number, onCap: () => void) {
  let calls = 0;
  let inFlight = 0;
  const queue: (() => void)[] = [];
  /** `ceiling` caps this read below the shared budget, so a bulk read class cannot starve later ones. */
  const limited = async <T>(read: () => Promise<T[]>, ceiling: number = maxCalls): Promise<T[]> => {
    if (calls >= Math.min(ceiling, maxCalls)) {
      onCap();
      return [];
    }
    calls++;
    if (inFlight >= maxInFlight) await new Promise<void>((resolve) => queue.push(resolve));
    else inFlight++;
    try {
      return await read();
    } finally {
      const next = queue.shift();
      if (next) next();
      else inFlight--;
    }
  };
  /** Calls issued so far (a refused read is not counted), for budget-aware callers. */
  return Object.assign(limited, { used: (): number => calls });
}

/** The engine reads {@link loadDeliveryGraphProgress} folds, gathered by narrow (page-bounded) queries. */
export async function readEngineFacts(
  engine: Pick<AppApi["engine"], "searchProcessInstances" | "searchElementInstances" | "searchVariables" | "searchUserTasks" | "searchIncidents">,
  pik: string,
  nodes: readonly ResolvedNodeRef[],
  /** Full-value fetch for a clipped row; absent → every clipped row is left unknown and flags `truncated`. */
  fetchFull?: (variableKey: string) => Promise<string | undefined>,
): Promise<{
  instances: { state: string }[];
  elements: ElementInstanceFact[];
  variables: VariableFact[];
  userTasks: UserTaskFact[];
  incidents: IncidentFact[];
  truncated: boolean;
}> {
  let truncated = false;
  // Concurrency limiter + total-call budget shared by every engine read of this request.
  const limited = createReadLimiter(ENGINE_MAX_IN_FLIGHT, ENGINE_MAX_CALLS, () => {
    truncated = true;
  });
  const page = <T>(rows: T[]): T[] => {
    if (rows.length >= ENGINE_SEARCH_PAGE) truncated = true;
    return rows;
  };
  // Root facts: one exact-name read per compiled `<element>_<fact>` (plus the PR fallbacks and the seed).
  // PR #1981 review: CORE reads (the seed, every agent's published status, the PR facts) are issued ahead
  // of the optional published facts, so a wide graph drops optional facts before it reports a completed
  // skipped agent as `satisfied`.
  const coreNames = new Set<string>(["nodeInputs"]);
  const optionalNames = new Set<string>();
  // Issue #1028: the agent's published status, so a completed skipped agent projects as `skipped`.
  for (const n of nodes) if (n.kind === "agent") coreNames.add(agentStatusVar(n.element));
  for (const n of nodes) if (n.kind === "agent" || n.kind === "connector") for (const f of ["pr", "prUrl"]) coreNames.add(`${n.element}_${f}`);
  for (const n of nodes) for (const f of n.emits) if (!coreNames.has(`${n.element}_${f.name}`)) optionalNames.add(`${n.element}_${f.name}`);
  const rootRead = (name: string, ceiling?: number) => limited(() => engine.searchVariables({ processInstanceKey: pik, scopeKey: pik, name }), ceiling);
  // The engine may return keys as numbers despite the typed shape; normalise every key to a string so root
  // (`scopeKey === pik`) and node-local (`varsByScope.get(elementInstanceKey)`) lookups share one representation.
  const normEl = (e: ElementInstanceFact): ElementInstanceFact => ({ ...e, elementInstanceKey: String(e.elementInstanceKey) });
  const normVar = (v: VariableFact): VariableFact => ({ ...v, scopeKey: String(v.scopeKey) });
  const elementSearch = async (elementId: string, state?: "ACTIVE") =>
    page(
      await limited(() =>
        engine.searchElementInstances(state ? { processInstanceKey: pik, elementId, state } : { processInstanceKey: pik, elementId }),
      ),
    ).map(normEl);
  const scopeVars = async (scopeKey: string) =>
    page(await limited(() => engine.searchVariables({ processInstanceKey: pik, scopeKey }))).map(normVar);

  const [instances, activeElements, userTasks, incidents] = await Promise.all([
    limited(() => engine.searchProcessInstances({ processInstanceKeys: [pik] })),
    limited(() => engine.searchElementInstances({ processInstanceKey: pik, state: "ACTIVE" })),
    limited(() => engine.searchUserTasks({ processInstanceKey: pik, state: "CREATED" })),
    limited(() => engine.searchIncidents({ processInstanceKey: pik, state: "ACTIVE" })),
  ]);
  const elements = new Map<string, ElementInstanceFact>();
  const setEl = (e: ElementInstanceFact) => elements.set(String(e.elementInstanceKey), normEl(e));
  for (const e of page(activeElements)) setEl(e);
  const variables = new Map<string, VariableFact>();
  const addVars = (rows: readonly VariableFact[]) => {
    for (const raw of rows) {
      const v = normVar(raw);
      variables.set(`${v.scopeKey}\u0000${v.name}`, v);
    }
  };

  // Issue #1668 / PR #1792 review: an agent step's issue claim runs in a CHILD instance
  // (`${ISSUE_CLAIM_GATE_PROCESS_ID}`, called from `<el>_claim`), so its lock-warning escalation and any
  // incident are invisible to the graph-instance reads above. Read the active claim-gate children and
  // attribute their tasks/incidents to the calling node (re-keyed onto `<el>_claim`).
  const childUserTasks: UserTaskFact[] = [];
  const childIncidents: IncidentFact[] = [];
  // PR #1981 review: each task-bearing child type (claim / lock-drain / human) reads its children's
  // COMPLETE lookups (attribution + task + incident) in small batches under its own share of the budget,
  // so a burst of one type (e.g. 47 drain gates) cannot spend the calls every other type's open tasks need.
  // Children past a type's share are deferred to {@link readChildOverflow}, which reads them with whatever
  // request budget is left once every type had its share, so a share is a floor, never a cap.
  const overflow: { keys: string[]; read: (ck: string) => Promise<void> }[] = [];
  const readChildren = async <C extends { processInstanceKey: string | number }>(children: readonly C[], read: (ck: string) => Promise<void>) => {
    const affordable = Math.floor(CHILD_TYPE_BUDGET / CHILD_READS);
    const kept = children.slice(0, affordable);
    if (children.length > affordable) overflow.push({ keys: children.slice(affordable).map((c) => String(c.processInstanceKey)), read });
    for (let i = 0; i < kept.length; i += CHILD_BATCH) await Promise.all(kept.slice(i, i + CHILD_BATCH).map((c) => read(String(c.processInstanceKey))));
  };
  // Complete lookups only (all CHILD_READS calls fit), under a ceiling that still leaves every ESSENTIAL root
  // read (the seed and each agent's status) its call below ENGINE_ROOT_VARS_CEILING; the speculative PR / PR
  // URL fallbacks are spent AFTER the open tasks (PR #1981 review: reserving them starved an 11th human
  // task). A child that cannot be read completely is dropped and flags the view truncated.
  const essentialNames = 1 + nodes.filter((n) => n.kind === "agent").length;
  const readChildOverflow = async () => {
    const ceiling = ENGINE_ROOT_VARS_CEILING - essentialNames;
    for (const { keys, read } of overflow) {
      for (let i = 0; i < keys.length; ) {
        const room = Math.floor((ceiling - limited.used()) / CHILD_READS);
        if (room <= 0) {
          truncated = true;
          return;
        }
        const batch = keys.slice(i, i + Math.min(CHILD_BATCH, room));
        await Promise.all(batch.map((ck) => read(ck)));
        i += batch.length;
      }
    }
  };
  const agentEls = new Set(nodes.filter((n) => n.kind === "agent").map((n) => n.element));
  const claiming = new Set(
    page(activeElements)
      .filter((e) => e.elementId.endsWith("_claim"))
      .map((e) => e.elementId.slice(0, -"_claim".length))
      .filter((el) => agentEls.has(el)),
  );
  if (claiming.size > 0) {
    const children = await limited(() =>
      engine.searchProcessInstances({ parentProcessInstanceKey: pik, processDefinitionId: ISSUE_CLAIM_GATE_PROCESS_ID, state: "ACTIVE" }),
    );
    await readChildren(page(children), async (ck) => {
        const fk = page(await limited(() => engine.searchVariables({ processInstanceKey: ck, scopeKey: ck, name: "featureKey" })))[0];
        const el = claimGateNodeElement(fk?.value, claiming);
        if (el === null) return;
        const [tasks, incs] = await Promise.all([
          limited(() => engine.searchUserTasks({ processInstanceKey: ck, state: "CREATED" })),
          limited(() => engine.searchIncidents({ processInstanceKey: ck, state: "ACTIVE" })),
        ]);
        for (const t of page(tasks)) childUserTasks.push({ ...t, elementId: `${el}_claim` });
        for (const i of page(incs)) childIncidents.push({ ...i, elementId: `${el}_claim` });
    });
  }

  // Issue #1362: an agent step whose repo-lock wait outlived its drain timeout parks in a CHILD
  // `${LOCK_DRAIN_GATE_PROCESS_ID}` instance (called from `<el>_lockDrain`). Attribute its task/incident
  // to the calling node through the gate's `nodeElement` input, re-keyed onto `<el>_lockDrain`. Discovered
  // against the COMPLETE agent set (as the `_slaCell` children below), never the single-page active
  // elements, so a busy graph cannot page a live `_lockDrain` out and drop its task.
  if (agentEls.size > 0) {
    const children = await limited(() => engine.searchProcessInstances({ parentProcessInstanceKey: pik, processDefinitionId: LOCK_DRAIN_GATE_PROCESS_ID, state: "ACTIVE" }));
    await readChildren(page(children), async (ck) => {
        const ne = page(await limited(() => engine.searchVariables({ processInstanceKey: ck, scopeKey: ck, name: "nodeElement" })))[0];
        const el = waitProbeNodeElement(ne?.value, agentEls);
        // An active drain-gate child we cannot attribute may hold an open escalation: never drop it
        // silently from a complete-looking view (PR #1981 review) — mark the view truncated instead.
        if (el === null) {
          truncated = true;
          return;
        }
        const [tasks, incs] = await Promise.all([
          limited(() => engine.searchUserTasks({ processInstanceKey: ck, state: "CREATED" })),
          limited(() => engine.searchIncidents({ processInstanceKey: ck, state: "ACTIVE" })),
        ]);
        for (const t of page(tasks)) childUserTasks.push({ ...t, elementId: `${el}_lockDrain` });
        for (const i of page(incs)) childIncidents.push({ ...i, elementId: `${el}_lockDrain` });
    });
  }

  // Issue #1916: a `human` node's task parks in a CHILD shared `delivery-human` cell (called from
  // `<el>_humanCell`). Attribute each active child's task/incident to its node through the cell's
  // `nodeElement` input, re-keyed onto the node's canonical task id so it reads exactly like an inlined one.
  const humanEls = new Set(nodes.filter((n) => n.kind === "human").map((n) => n.element));
  if (humanEls.size > 0) {
    const children = await limited(() => engine.searchProcessInstances({ parentProcessInstanceKey: pik, processDefinitionId: DELIVERY_HUMAN_PROCESS_ID, state: "ACTIVE" }));
    await readChildren(page(children), async (ck) => {
        const ne = page(await limited(() => engine.searchVariables({ processInstanceKey: ck, scopeKey: ck, name: "nodeElement" })))[0];
        const el = waitProbeNodeElement(ne?.value, humanEls);
        if (el === null) return;
        const [tasks, incs] = await Promise.all([
          limited(() => engine.searchUserTasks({ processInstanceKey: ck, state: "CREATED" })),
          limited(() => engine.searchIncidents({ processInstanceKey: ck, state: "ACTIVE" })),
        ]);
        for (const t of page(tasks)) childUserTasks.push({ ...t, elementId: deliveryHumanNodeTaskId(el) });
        for (const i of page(incs)) childIncidents.push({ ...i, elementId: `${el}_humanCell` });
    });
  }

  await readChildOverflow();

  // The root facts, after every child task read and core-first (PR #1981 review): the limiter counts calls
  // in issue order, so the seed, statuses and PR facts are spent before any optional published fact.
  for (const rows of await Promise.all([...coreNames, ...optionalNames].map((name) => rootRead(name, ENGINE_ROOT_VARS_CEILING)))) addVars(page(rows));

  // PR #1849 review (issue #1814): an agent node's work-SLA check runs in a CHILD `agent-work-sla`
  // instance called from `<el>_slaCell`, so an incident on its `sla-check` is invisible to the reads
  // above. Read the ACTIVE children (an incident only lives on an active instance), attribute each to its
  // caller by its root `nodeElement`, and re-key the incident onto `<el>_slaCell` so the node fails.
  // PR #1849 review: attribute against the COMPLETE agent set, not the (single-page) ACTIVE `_slaCell`
  // elements — a parallel graph can page a live `_slaCell` out, which would drop its child incident.
  // PR #1907 review (issue #1813): the same holds for an agent node's converge/merge enrollment, a CHILD
  // `converge-cell` instance called from `<el>_enroll` — its incident is re-keyed onto `<el>_enroll`.
  // Issue #1815: a connector node's dispatch / hand-off runs in a CHILD `delivery-connector` instance
  // called from `<el>_task` / `<el>_hoUnlock` — its incident is re-keyed onto `<el>_task` so the node fails.
  const connectorEls = new Set(nodes.filter((n) => n.kind === "connector").map((n) => n.element));
  const nodeChildCells: readonly (readonly [string, string, ReadonlySet<string>])[] = [
    [AGENT_WORK_SLA_PROCESS_ID, "_slaCell", agentEls],
    [CONVERGE_CELL_PROCESS_ID, "_enroll", agentEls],
    [DELIVERY_CONNECTOR_PROCESS_ID, "_task", connectorEls],
  ];
    await Promise.all(
      nodeChildCells.filter(([, , els]) => els.size > 0).map(async ([processDefinitionId, suffix, callerEls]) => {
        const children = await limited(() => engine.searchProcessInstances({ parentProcessInstanceKey: pik, processDefinitionId, state: "ACTIVE" }));
        await Promise.all(
          page(children).map(async (child) => {
            const ck = String(child.processInstanceKey);
            const ne = page(await limited(() => engine.searchVariables({ processInstanceKey: ck, scopeKey: ck, name: "nodeElement" })))[0];
            const el = waitProbeNodeElement(ne?.value, callerEls);
            if (el === null) return;
            for (const i of page(await limited(() => engine.searchIncidents({ processInstanceKey: ck, state: "ACTIVE" })))) {
              childIncidents.push({ ...i, elementId: `${el}${suffix}` });
            }
          }),
        );
      }),
    );

  // Issue #1812: the `wait-probe` children (one per `<el>_probeLoop` call; a re-armed wait calls it again).
  // Each child names its caller node in its root `nodeElement` variable. Polls loop inside the child's
  // ONE `probe-loop` subProcess (seeded `ready`/`detail`/`observed`), and the boundary last attempt writes
  // its result to the child ROOT — re-scoped here onto the re-keyed `<el>_lastAttempt` instance.
  // A re-armed wait leaves one child per generation and the NEWEST one wins: walk newest-first (numeric
  // key), keep the first child per node, and stop once every wait node is attributed.
  const attribute = async (rows: readonly { processInstanceKey: string | number }[], byNode: Map<string, string>, waitEls: ReadonlySet<string>) => {
    const ordered = rows.map((r) => String(r.processInstanceKey)).sort((a, b) => compareKeysDesc(a, b));
    for (const ck of ordered) {
      if (byNode.size === waitEls.size) break;
      const ne = page(await limited(() => engine.searchVariables({ processInstanceKey: ck, scopeKey: ck, name: "nodeElement" })))[0];
      const el = waitProbeNodeElement(ne?.value, waitEls);
      if (el !== null && !byNode.has(el)) byNode.set(el, ck);
    }
  };
  // The node's `<el>_probeLoop` instances on the parent (the ACTIVE one while live, else every one), read
  // ONCE and shared by the node loop below and by discovery: a node with none has never called its
  // probe child, so historical discovery must not spend calls looking for it.
  const waitEls = new Set(nodes.filter((n) => n.kind === "wait").map((n) => n.element));
  const probeLoopsByNode = new Map<string, Promise<ElementInstanceFact[]>>();
  const probeLoopsOf = (el: string): Promise<ElementInstanceFact[]> => {
    let p = probeLoopsByNode.get(el);
    if (p === undefined) {
      p = (async () => {
        const active = await elementSearch(`${el}_probeLoop`, "ACTIVE");
        return active.length > 0 ? active : await elementSearch(`${el}_probeLoop`);
      })();
      probeLoopsByNode.set(el, p);
    }
    return p;
  };
  // PR #1839 review: the ACTIVE children are read FIRST and on their own, so a history of >1 page of
  // completed generations can never page the live child (its probe result and incidents) out.
  const liveProbeChildren = (async () => {
    const byNode = new Map<string, string>();
    if (waitEls.size === 0) return byNode;
    const live = page(
      await limited(() => engine.searchProcessInstances({ parentProcessInstanceKey: pik, processDefinitionId: WAIT_PROBE_PROCESS_ID, state: "ACTIVE" })),
    );
    await attribute(live, byNode, waitEls);
    return byNode;
  })();
  // PR #1839 review: historical discovery runs only AFTER the live read, only for wait nodes that have
  // actually called their probe child (an executed `<el>_probeLoop`) and have no live child — so a
  // not-yet-started downstream wait never forces a scan of every historical child, and the live
  // children's facts are never starved of the shared call budget by history lookups.
  let historyProbeChildren: Promise<Map<string, string>> | undefined;
  const historyFor = (): Promise<Map<string, string>> => {
    historyProbeChildren ??= (async () => {
      const live = await liveProbeChildren;
      const executed = await Promise.all([...waitEls].map(async (el) => ((await probeLoopsOf(el)).length > 0 ? el : null)));
      const targets = new Set(executed.filter((el): el is string => el !== null && !live.has(el)));
      const byNode = new Map<string, string>();
      if (targets.size === 0) return byNode;
      const rows = page(await limited(() => engine.searchProcessInstances({ parentProcessInstanceKey: pik, processDefinitionId: WAIT_PROBE_PROCESS_ID })));
      await attribute(rows, byNode, targets);
      return byNode;
    })();
    return historyProbeChildren;
  };
  // PR #1839 review: discovery is awaited only after later parent reads, so mark it handled NOW — a
  // rejection meanwhile would otherwise be an unhandled rejection that can terminate the host. The
  // original promise still rejects for its awaiter, so the error still reaches the caller.
  liveProbeChildren.catch(() => undefined);
  const probeChildOf = async (el: string): Promise<string | undefined> => {
    const live = (await liveProbeChildren).get(el);
    if (live !== undefined) return live;
    if ((await probeLoopsOf(el)).length === 0) return undefined;
    return (await historyFor()).get(el);
  };
  const readWaitProbeChildren = async (el: string) => {
    const ck = await probeChildOf(el);
    if (ck !== undefined) {
      // PR #1839 review: never one unfiltered (paged) history read — every poll adds probe/gateway/timer
      // rows, so a long wait would page its loop or last attempt out. Read the ACTIVE elements, plus the
      // two singleton scopes (`probe-loop`, `probe-last-attempt`) by exact element id.
      const [active, loops, lasts, incs] = await Promise.all([
        limited(() => engine.searchElementInstances({ processInstanceKey: ck, state: "ACTIVE" })),
        limited(() => engine.searchElementInstances({ processInstanceKey: ck, elementId: "probe-loop" })),
        limited(() => engine.searchElementInstances({ processInstanceKey: ck, elementId: "probe-last-attempt" })),
        limited(() => engine.searchIncidents({ processInstanceKey: ck, state: "ACTIVE" })),
      ]);
      const rekeyed = [...page(active), ...page(loops), ...page(lasts)]
        .map(normEl)
        .flatMap((e) => {
          const suffix = WAIT_PROBE_ELEMENT_SUFFIX[e.elementId];
          return suffix === undefined ? [] : [{ ...e, elementId: `${el}${suffix}` }];
        });
      for (const e of rekeyed) setEl(e);
      const loop = rekeyed.filter((e) => e.elementId === `${el}_probeLoop`).sort(byKeyDesc)[0];
      if (loop !== undefined) addVars(page(await limited(() => engine.searchVariables({ processInstanceKey: ck, scopeKey: loop.elementInstanceKey }))));
      // Issue #1065: a not-ready poll writes its backed-off cadence to the child ROOT; re-scope it onto the
      // parked poll wait it arms, so it is never confused with the node's seeded (un-backed-off) cadence.
      const poll = rekeyed.filter((e) => e.elementId === `${el}_waitPoll` && e.state === "ACTIVE").sort(byKeyDesc)[0];
      if (poll !== undefined) {
        const every = page(await limited(() => engine.searchVariables({ processInstanceKey: ck, scopeKey: ck, name: "probePollEvery" })));
        // The loop may have moved on between the two reads, making this a LATER poll's cadence. Only a poll
        // wait that is still parked now owns it; otherwise leave the next poll time unknown for this read.
        const still = page(
          await limited(() => engine.searchElementInstances({ processInstanceKey: ck, elementInstanceKey: poll.elementInstanceKey, state: "ACTIVE" })),
        );
        if (still.some((e) => String(e.elementInstanceKey) === poll.elementInstanceKey)) {
          addVars(every.map((v) => ({ ...v, scopeKey: poll.elementInstanceKey })));
        }
      }
      const last = rekeyed.filter((e) => e.elementId === `${el}_lastAttempt`).sort(byKeyDesc)[0];
      if (last !== undefined) {
        // PR #1839 review: read the final-attempt result BY NAME — an unfiltered child-root read also
        // returns the graph variables the call activity propagates, which can page these out.
        const rootPages = await Promise.all(
          WAIT_PROBE_RESULT_VARS.map((name) => limited(() => engine.searchVariables({ processInstanceKey: ck, scopeKey: ck, name }))),
        );
        addVars(rootPages.flatMap((rows) => page(rows)).map((v) => ({ ...v, scopeKey: last.elementInstanceKey })));
      }
      for (const i of page(incs)) {
        const suffix = i.elementId === undefined ? undefined : WAIT_PROBE_ELEMENT_SUFFIX[i.elementId];
        childIncidents.push({ ...i, elementId: `${el}${suffix ?? "_probeLoop"}` });
      }
    }
  };

  // Node-owned scopes are read by SCOPE KEY of the node's own element instances — never by a process-wide
  // name search, which other nodes' same-named variables would overflow past one page.
  await Promise.all(
    nodes.map(async (n) => {
      const bodies = await elementSearch(n.element);
      for (const e of bodies) setEl(e);
      if (n.kind === "wait") {
        // Issue #1812: a wait node's probe loop + last attempt run in a CHILD `wait-probe` instance called
        // from `<el>_probeLoop`. Read the node's children and re-key their elements onto the node's
        // `<el>_*` ids, so the derivation attributes them exactly as it did the inline body.
        // A run compiled before #1812 still INLINES the body: one `<el>_probeLoop` subProcess whose polls
        // loop inside it (`_task` → `_gw` → `_waitPoll` → `_task`), each overwriting the null-seeded
        // `ready`/`detail`/`observed` there. Read it: the ACTIVE instance while live, else the newest.
        const loops = await probeLoopsOf(n.element);
        const loop = [...loops].sort(byKeyDesc)[0];
        if (loop !== undefined) {
          setEl(loop);
          addVars(await scopeVars(loop.elementInstanceKey));
        }
        for (const e of await elementSearch(`${n.element}_lastAttempt`)) setEl(e);
        for (const e of bodies) addVars(await scopeVars(e.elementInstanceKey));
        await readWaitProbeChildren(n.element);
      } else if (n.kind === "agent" || n.kind === "connector") {
        const inner = await Promise.all(PR_SCOPE_SUFFIXES.map((s) => elementSearch(`${n.element}${s}`)));
        for (const e of [...bodies, ...inner.flat()]) {
          setEl(e);
          addVars(await scopeVars(e.elementInstanceKey));
        }
      }
    }),
  );
  // Clipped rows (bound facts, probe results, child PR keys, the nodeInputs seed) are resolved to their
  // full value through the SAME limiter and call budget. Any row that cannot be resolved (no fetcher,
  // budget exhausted, fetch failed) stays clipped — so it is read as unknown — and flags the view
  // `truncated`, never silently claiming completeness.
  await Promise.all(
    [...variables.entries()]
      .filter(([, v]) => v.isTruncated === true)
      .map(async ([key, v]) => {
        const full =
          fetchFull && v.variableKey
            ? (
                await limited(async () => {
                  const value = await fetchFull(v.variableKey ?? "");
                  return value === undefined ? [] : [value];
                })
              )[0]
            : undefined;
        if (full === undefined) truncated = true;
        else variables.set(key, { ...v, value: full, isTruncated: false });
      }),
  );
  return {
    instances,
    elements: [...elements.values()],
    variables: [...variables.values()],
    userTasks: [...page(userTasks), ...childUserTasks],
    incidents: [...page(incidents), ...childIncidents],
    truncated,
  };
}
