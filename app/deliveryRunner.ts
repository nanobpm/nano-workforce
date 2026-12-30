// nano-workforce — the delivery-graph RUNNER (ADR 0005 slice S4). The integration step that turns the
// PURE compiled preview (S1's `compileDeliveryGraph`) into a RUNNING, engine-native process: it deploys
// the compile-to-native one-shot definition and starts an instance, seeding each node's config so the
// inlined subProcess bodies (agent/wait/human/connector) delegate to their existing worker / user-task
// bodies. It builds NO execution machinery of its own (Decision 2 — the graph SCHEDULES; the engine
// runs it); its whole job is deploy + seed + start.
//
// Definition lifecycle (the ADR open question, resolved here): the deployed process id is
// CONTENT-ADDRESSED — `delivery-graph-<sha256(semanticBpmn)[:12]>` (the pre-layout semantic model, NOT
// the laid-out `bpmn` — issue #716). Identical graphs compile byte-identically
// (S1 determinism) → identical id → an idempotent redeploy (the engine versions the same id, never a
// duplicate definition per run); different graphs get different ids and never collide; and because the
// id ENCODES its content, a stale one-shot definition is GC-identifiable by a later sweeper (out of
// scope to implement the sweeper — the naming is what enables it). The base id the compiler emits
// (`DELIVERY_GRAPH_PROCESS_ID`) is the single substitution target, so the runner never hardcodes it.

import { createHash, randomUUID } from "node:crypto";
import type { EngineClient } from "@nanobpm/urban";
import type { DeliveryFact, DeliveryGraph, DeliveryNode } from "../nano-generated/api-io.d.ts";
import { agentQueueLimit } from "./agentBudgets.ts";
import { TRANSCRIPT_URL_BASE_VAR, transcriptUrlBaseFor } from "./agentic/transcript-url.ts";
import { AGENT_SLA_TIMEOUT } from "./agentSla.ts";
import { isPlausibleBranchName } from "./baseBranch.ts";
import { isConvergeTarget } from "./convergeTargets.ts";
import { type BoundFact, resolveConvergePr } from "./deliveryConnector.ts";
import { analyzeExclusiveTopology, closingIssuesOf, deliveryNodeFacts, exclusiveSplitNodes, redactConnectorValue, resolveDeliveryFrom } from "./deliveryGraph.ts";
import { AGENT_REPO_SPEC_HEADER, AGENT_SLA_CHECK_MAX_INTERVAL, AGENT_TERMINAL_SUCCESS_STATUSES, agentEnrollmentTarget, assertNever, compileDeliveryGraph, DELIVERY_GRAPH_PROCESS_ID, DELIVERY_NODE_DEFAULT_TIMEOUT, PR_RECONCILE_FIELDS, PR_RECONCILE_PLACEHOLDER, producerGuardFacts, redactFreeText, redactProbeTargetForDisplay, requiredEmitsByNodeId, skipNullableEmits } from "./deliveryGraphCompiler.ts";
import { GENERIC_HUMAN_FORM, resolveHumanForm } from "./deliveryHuman.ts";
import type { DeliveryLayoutInfo, LayoutWithFallbackOptions } from "./deliveryLayout.ts";
import { deriveEffectiveSettings, type EffectiveSettings } from "./effectiveSettings.ts";
import { renderFrictionNotes } from "./frictionNotes.ts";
import { DEFAULT_PRIORITY } from "./priority.ts";
import { parsePr } from "./prParse.ts";
import { renderPublicArtefactHygiene } from "./publicArtefactHygiene.ts";
import { renderPushContract } from "./pushContract.ts";
import { DEFAULT_PROBE_POLL_EVERY, parseProbe, readinessPollEvery, readinessTimeout } from "./readiness.ts";
import { agentNodeRepoEnvelope, flattenAgentTaskEnvelope, isResolvableRepo, RepoEnvelopeConflictError, RepoEnvelopeUnresolvedError, runScopedBranch } from "./repoEnvelope.ts";
import { LOCK_DRAIN_TIMEOUT } from "./repoLock.ts";
import { normaliseRepo } from "./repoLockStore.ts";
import { isoDuration, isoDurationToMs } from "./reviewWait.ts";

/** The content digest of a compiled graph — `sha256(semanticBpmn)[:12]` — the single source of truth
 * for the content-addressed deploy id (`delivery-graph-<digest>`) AND the dispatch fence's default
 * idempotency key + the staged-proposal primary key. The runner (deploy id),
 * `app/deliveryGraphDispatch` (dedupe key), and `app/deliveryGraphProposals` (proposal digest) all
 * derive from THIS one function so they can never drift on how a graph is addressed.
 *
 * The digest is taken over the graph's SEMANTIC BPMN (the pre-layout `compileDeliveryGraphSemantic`
 * output), NOT the laid-out `bpmn` (issue #716). The diagram interchange is DERIVED deterministically
 * from the semantic model, so the semantic BPMN is the true canonical content of a graph — and, unlike
 * the laid-out BPMN, it is available WITHOUT the CPU-bound `layoutBpmn` pass. This lets the agent-facing
 * compile+stage doors content-address (and stage) a graph on the fast path while the expensive layout is
 * deferred to the operator's preview/dispatch. Every caller MUST pass a `semanticBpmn` so the address
 * stays consistent across staging, preview, dispatch, and deploy. */
export function deliveryGraphDigest(semanticBpmn: string): string {
  return createHash("sha256").update(semanticBpmn).digest("hex").slice(0, 12);
}

/** The bounded-timeout / SLA envelope every node inherits (Decision: bounded → escalate). ISO-8601
 * durations. Defaults are conservative; a caller (the S5 door) may tighten them per run. */
export interface DeliveryRunTimeouts {
  /** `agent`/`connector` service-node bounded timeout before it escalates onto a human-completable task. */
  nodeTimeout?: string;
  /** `wait` gate poll budget before it escalates (the engine bound; the probe itself is read-only). */
  probeTimeout?: string;
  /** `human` node SLA before it records an `escalated` outcome and settles. */
  escalationSlaTimeout?: string;
  /** `wait` gate retry cadence owned by the engine. */
  probePollEvery?: string;
  /** Bound on an agent step's repo-lock wait before it raises the lock-drain escalation (issue #1362);
   *  seeded as the run-root `lockDrainTimeout` (default {@link LOCK_DRAIN_TIMEOUT}, as feature runs). */
  lockDrainTimeout?: string;
  /** Optional explicit assignee for `human` nodes + escalation tasks (else candidate-group routed). */
  escalationAssignee?: string | null;
  /** Optional candidate group for the run's escalation tasks (issue #1189), seeded as the run-root
   *  `escalationCandidateGroup` the canonical candidateGroups FEEL reads (absent → `operators`). */
  escalationCandidateGroup?: string | null;
  /** Opt-in escalation steward (issue #889): when true, this run's escalations (human nodes, service
   * node escalation twins, and any `converge*` connector's enrolled PR) become eligible for steward
   * auto-resolution. Seeded as a run-root variable and persisted on the `delivery_graph_runs` row. */
  autoResolveEscalations?: boolean;
  /** Where the resolved opt-in came from (issue #1357); the dispatch door resolves it. */
  autoResolveEscalationsSource?: "explicit" | "default";
  /** Issue #2053: the run's priority, seeded as the run-root `priority` every job reads. */
  priority?: number;
}

export interface DeliveryRunOptions extends DeliveryRunTimeouts {
  /** Layout seam (injected layout fn / budget) for the DI pass (issue #1005). Default: the real
   * off-thread layout bounded by `NANO_DELIVERY_LAYOUT_TIMEOUT_MS`. */
  layout?: LayoutWithFallbackOptions;
  /** A per-run token that scopes each `wait` node's gate key (`<runKey>:<element>`) so two concurrent
   * runs of the same graph never share a gate correlation. Defaults to a fresh random per-run token
   * (`randomUUID()`) — NOT the graph digest, which every run of an identical graph would share and so
   * cross-correlate. Pass an explicit `runKey` only when you need a reproducible/externally-owned gate
   * scope. */
  runKey?: string;
  /** The token generated agent branches are scoped by (issue #1175). Defaults to `runKey`. The dispatch
   * door passes a FRESH scope when it relaunches a run that already finished (`done`/`abandoned`), so the
   * new execution never reuses the earlier execution's (possibly merged) branches, while a retry of
   * unfinished work keeps the same scope and so its WIP branch. */
  branchScope?: string;
  /** OPTIONAL run-level `owner/repo` DEFAULT for `agent` nodes that do not declare their own
   * `repository`. Per issue #739 the repository-provisioning envelope
   * (`io.nanobpm.agentTask.repository`) is seeded PER agent cell from that node's own declared
   * `repository`/`baseBranch` (`injectAgentRepoEnvelopes`, POST-digest, onto each service task's
   * `<zeebe:taskHeaders>`), with this run-level value as the FALLBACK when a node omits it — so a
   * heterogeneous cross-repo graph (each node a different repo) needs no run-level repo at all. Each
   * cell's servicing `senior:*` job provisions an ISOLATED throwaway clone instead of inheriting the
   * worker's launch dir (issue #684/#686 — the same isolation the legacy feature/plan paths got in
   * #685).
   *
   * Issue #729/#739: the envelope is REQUIRED (per node) unless the run is EXPLICITLY `repoless`. A run
   * that is not `repoless` but has an `agent` node whose repository resolves to neither a declared value
   * nor this run-level fallback throws `RepoEnvelopeUnresolvedError` at seed time (a loud launch failure)
   * rather than silently degrading to the shared launch-dir behaviour that let concurrent fan-out
   * workers clobber one checkout. */
  repository?: string | null;
  /** OPTIONAL run-level base-branch DEFAULT for `agent` nodes that declare a `repository` but no
   * `baseBranch` — the `ref` the harness checks out in the isolated clone (the PRE-PR shape: no PR head
   * exists yet). Per issue #776 the harness itself cuts the deterministic `feat/<node.id>` branch off
   * this base (emitted as `branch.create`) so a forgetful agent can never be left committing on the base
   * branch; a node with a resolvable repository but no base clones the repo's default branch, so this is
   * a convenience default, not a hard requirement. */
  baseBranch?: string | null;
  /** EXPLICIT opt-out of repository provisioning (issue #729). `true` → the run is dispatched with NO
   * isolation envelope on ANY node (the per-node headers are stripped, the legacy launch-dir behaviour),
   * for a genuinely repo-less graph (e.g. one with no `agent` nodes that touch a checkout). This must be
   * a CONSCIOUS choice at the dispatch door so the default can never silently share a checkout: when it
   * is not set, every `agent` node must resolve a repository (its own or the run-level fallback) and an
   * unresolved node is a hard launch failure, not a silent no-envelope fallback. */
  repoless?: boolean;
  /** Opt-in activation guidance (issue #1562): per agent node, the advisory text to append to its
   * seeded `appendPrompt` ("" for none). Absent (the default) leaves every prompt unchanged. */
  activationGuidance?: (nodeId: string, repo: string | null, element: string) => { text: string };
}

const DEFAULTS: Required<Omit<DeliveryRunTimeouts, "lockDrainTimeout" | "escalationAssignee" | "escalationCandidateGroup" | "autoResolveEscalations" | "autoResolveEscalationsSource" | "priority">> = {
  nodeTimeout: DELIVERY_NODE_DEFAULT_TIMEOUT,
  probeTimeout: "PT30M",
  probePollEvery: DEFAULT_PROBE_POLL_EVERY,
  escalationSlaTimeout: "P1D",
};

/** Shared empty required-emit set for a node whose declared emits are all routing-only (or which
 * declares none) — avoids allocating a throwaway `Set` per such node while seeding. */
const EMPTY_REQUIRED_EMITS: ReadonlySet<string> = new Set<string>();

/** The per-node config the compiled subProcess ioMappings read from `nodeInputs.<element>`. A closed
 * union mirrored by the compiler's `ioMappingLines` — the two must agree on field names (a drift here
 * silently seeds `null` into a node body), so both derive from the same node kinds. */
type NodeInput =
  | { jobType: string; appendPrompt: string; timeout: string; slaCheckEvery: string; queueWait: string; lock: AgentStepLock; claim?: AgentStepClaim; enrollment?: { target: string; dedupeKey: string; runKey: string } }
  | { gateKey: string; probe: unknown; probeTimeout: string; probePollEvery: string; probePollEveryDefaulted: boolean }
  | { escalationSlaTimeout: string; escalationAssignee: string | null; prompt: string; nodeId: string; emits: DeliveryFact[] }
  | { target: string; dedupeKey: string | null; payload: Record<string, unknown> | null; timeout: string; handoffLocks?: HandoffLock[]; targetRepo?: string | null };

/** The ONE rule for the repository a `converge*` connector's PR lives in (issue #1189 review): a literal
 *  `owner/name#N` / PR URL is its own repository; a late-bound PR bound to the producer's CANONICAL `pr`
 *  fact (`<node>.pr`) is the producer agent's checkout repository (where it opens the PR — the post-push
 *  reconcile refuses an agent-reported PR in any other repository); anything else is UNRESOLVED (`null`).
 *  Shared by the dispatch write-access scope and the seeded `targetRepo` the cancel door checks. */
export function convergeConnectorRepo(payloadPr: unknown, producerRepo: (nodeId: string) => string | null): string | null {
  const raw = typeof payloadPr === "string" ? payloadPr.trim() : "";
  const literal = parsePr(raw)?.repo ?? null;
  if (literal !== null) return literal;
  const dot = raw.lastIndexOf(".");
  return dot > 0 && raw.slice(dot + 1) === "pr" ? producerRepo(raw.slice(0, dot)) : null;
}

/** A hold-to-end agent step's repo lock a downstream converge connector releases once its PR enrollment
 * is durable (issue #1372): the enrolled PR run is then the repo's in-flight holder (`implicitHolders`),
 * so protection transfers to the tracked PR with no gap and the step's hold no longer outlives it. */
export interface HandoffLock {
  repo: string;
  runKey: string;
}

/** The repo lock an `agent` step takes (issue #1348): the step's resolved repository (null for a
 * `repoless` run or an unresolvable cell — no lock) and its node-qualified lock run key. The compiled
 * lock scaffold reads both from `nodeInputs.<el>.lock`. */
export interface AgentStepLock {
  repo: string | null;
  runKey: string;
  /** Keep the shared hold past the step's own completion (PR #1363 review): the step feeds a downstream
   * `connector[converge*]` that enrolls its PR, so releasing at the step's end would leave the repo with
   * no holder until enrollment and let a queued exclusive run in. The connector releases it once the
   * enrollment is durable (issue #1372 hand-off); the graph's terminal reconciliation
   * (`pollDeliveryGraphPhase`) or the cancel door is the backstop. */
  holdToEnd: boolean;
  /** The `isoDuration`-normalised drain bound on this step's lock wait (issue #1362), read by the compiled
   *  `<el>_ldBe` timer from here rather than a bare variable an agent emit could shadow. */
  drainTimeout: string;
}

/** One issue an `agent` step claims (issue #1668): the repository, the number, and `owner/repo#N`. */
export interface AgentStepClaimTarget {
  repo: string;
  issueNumber: number;
  issue: string;
}

/** The issue-assignment claims an `agent` step takes before its first job (issues #1668, #1795): EVERY
 * distinct issue its instruction CLOSES (via the ONE closing grammar, {@link closingIssuesOf}) — absent
 * when it closes none, so the compiled `<el>_claim` gate skips. The compiled scaffold runs one
 * `issue-claim-gate` call per entry of `targets` (a multi-instance call activity), so each held target
 * raises its own lock-warning escalation. `repo`/`issueNumber`/`issue` mirror the FIRST target.
 * `runKey` is the claim ledger's run key, the step's node-qualified lock key, so the poller's run-ended
 * release resolves every target through its graph run. The compiled claim scaffold reads it from
 * `nodeInputs.<el>.claim`. */
export interface AgentStepClaim extends AgentStepClaimTarget {
  targets: AgentStepClaimTarget[];
  /** The targets this step hands back when it is skipped (issue #2017): those NO other step of the graph
   * also closes. A shared target has one GitHub assignment, which a sibling may be working under, so it is
   * left to the run-ended reconcile. Set by {@link seedReleasableClaims}. */
  releasable?: AgentStepClaimTarget[];
  runKey: string;
}

/** The claim seed for an agent step whose instruction is `prompt` (issues #1668, #1795). A bare `#N`
 * resolves against the step's repository. */
export function agentStepClaim(prompt: string, repo: string | null | undefined, runKey: string, element: string): { claim?: AgentStepClaim } {
  const targets = closingIssuesOf(prompt, repo).map((t) => ({ repo: t.repo, issueNumber: t.number, issue: `${t.repo}#${t.number}` }));
  const first = targets[0];
  if (!first) return {};
  return { claim: { ...first, targets, runKey: agentStepLockRunKey(runKey, element) } };
}

/** Seed each step claim's {@link AgentStepClaim.releasable} from the graph's full set of claims (issue #2017). */
export function seedReleasableClaims(claims: readonly AgentStepClaim[]): void {
  const keyOf = (t: AgentStepClaimTarget): string => t.issue.toLowerCase();
  const closers = new Map<string, number>();
  for (const c of claims) for (const k of new Set(c.targets.map(keyOf))) closers.set(k, (closers.get(k) ?? 0) + 1);
  for (const c of claims) c.releasable = c.targets.filter((t) => closers.get(keyOf(t)) === 1);
}

/** Agent node ids that hand their output to a downstream converge connector (PR #1363 review) — the
 * steps whose repo lock must be held until the graph ends rather than released at the step's end. */
export function agentsFeedingConvergeConnector(graph: Pick<DeliveryGraph, "nodes" | "edges">): Set<string> {
  const converge = new Set(graph.nodes.filter((n) => n.kind === "connector" && isConvergeTarget(String(n.connector?.target ?? "").trim())).map((n) => n.id));
  const agents = new Set(graph.nodes.filter((n) => n.kind === "agent").map((n) => n.id));
  const out = new Set<string>();
  // Resolve `from` with the validator's canonical rule (a node id may contain dots; a fact cannot) —
  // never split on the first dot, which maps `open.impl.pr` to `open`.
  const nodeFacts = deliveryNodeFacts(graph);
  for (const e of graph.edges ?? []) {
    const from = resolveDeliveryFrom(String(e.from), nodeFacts).nodeId;
    if (agents.has(from) && converge.has(String(e.to))) out.add(from);
  }
  return out;
}

/** The hold-to-end agent locks each converge connector takes over (issue #1372), keyed by connector node
 * id. A connector hands off ONLY the hold of the producer whose PR it actually enrolls — its effective
 * binding under the ONE canonical {@link resolveConvergePr} rule (as `completionPolicyErrors` derives it),
 * so a connector selecting another producer's PR never frees an unrelated step's hold (PR #1788 review).
 * A literal or ambiguous binding hands off nothing: that step keeps its hold to the graph's end. */
export function convergeHandoffLocks(
  graph: Pick<DeliveryGraph, "nodes" | "edges">,
  holdToEnd: ReadonlySet<string>,
  lockRepoByNodeId: ReadonlyMap<string, string | null>,
  lockRunKeyOf: (nodeId: string) => string,
): Map<string, HandoffLock[]> {
  const nodeFacts = deliveryNodeFacts(graph);
  const converge = new Map<string, unknown>();
  for (const n of graph.nodes) {
    if (n.kind === "connector" && isConvergeTarget(String(n.connector?.target ?? "").trim())) {
      converge.set(n.id, n.connector?.payload?.pr);
    }
  }
  const bound = new Map<string, BoundFact[]>();
  for (const e of graph.edges ?? []) {
    const to = String(e.to);
    if (!converge.has(to)) continue;
    const { nodeId, fact } = resolveDeliveryFrom(String(e.from), nodeFacts);
    if (fact === undefined) continue; // an un-faceted edge threads no bound fact at runtime
    const list = bound.get(to) ?? [];
    list.push({ from: nodeId, name: fact, value: { producer: nodeId } });
    bound.set(to, list);
  }
  const out = new Map<string, HandoffLock[]>();
  for (const [connectorId, payloadPr] of converge) {
    const facts = bound.get(connectorId) ?? [];
    const selected = resolveConvergePr(payloadPr, facts);
    const hit = facts.find((b) => b.value === selected);
    // Only the producer's CANONICAL `pr` fact is the PR it opened (as `completionPolicyErrors` requires);
    // an alternate PR-valued fact (e.g. `a.otherPr`) enrolls some other PR, so it frees nobody's hold.
    const producer = hit !== undefined && hit.name === "pr" ? hit.from : undefined;
    if (producer === undefined || !holdToEnd.has(producer)) continue;
    const repo = lockRepoByNodeId.get(producer) ?? null;
    if (repo === null) continue;
    out.set(connectorId, [{ repo, runKey: lockRunKeyOf(producer) }]);
  }
  return out;
}

/** Narrowed deadlock guard (issue #1372, PR #1788 review): with the connector hand-off a hold-to-end step
 * A frees its lock when a connector enrolling A's PR runs — so the graph still deadlocks when another
 * agent B locking the SAME repo must finish before EVERY such releaser (e.g. fan-in `A.pr → C`, `A → B`,
 * `B → C`): a queued exclusive (writer priority) blocks B while A still holds. A step with no releaser
 * (an un-bound feed) keeps its hold to the graph's end, so ANY same-repo agent downstream of it
 * deadlocks the same way. Reject both shapes at submit. Repos compare on the lock store's canonical key. */
export function holdToEndDeadlocks(
  graph: Pick<DeliveryGraph, "nodes" | "edges">,
  holdToEnd: ReadonlySet<string>,
  lockRepoByNodeId: ReadonlyMap<string, string | null>,
  releasersOf: ReadonlyMap<string, readonly string[]>,
): { path: string; message: string }[] {
  const nodeFacts = deliveryNodeFacts(graph);
  const next = new Map<string, Set<string>>();
  const prev = new Map<string, Set<string>>();
  const resolved: { fromNode: string; to: string; when?: unknown; default?: unknown }[] = [];
  for (const e of graph.edges ?? []) {
    const from = resolveDeliveryFrom(String(e.from), nodeFacts).nodeId;
    const to = String(e.to);
    resolved.push({ fromNode: from, to, when: e.when, default: e.default });
    const set = next.get(from) ?? new Set<string>();
    set.add(to);
    next.set(from, set);
    const ps = prev.get(to) ?? new Set<string>();
    ps.add(from);
    prev.set(to, ps);
  }
  // The compiler's join semantics (PR #1788 review): a fan-in compiles to a PARALLEL AND-join — it runs
  // only after EVERY producer completes — unless the shared topology marks it an exclusive (first-token)
  // merge. Derived from the ONE `analyzeExclusiveTopology` the compiler uses, so the two never drift.
  const nodeIds = (graph.nodes ?? []).map((n) => String(n.id));
  const forwardAdj = new Map<string, string[]>(nodeIds.map((id) => [id, [...(next.get(id) ?? [])]]));
  const { mergeNodes } = analyzeExclusiveTopology(nodeIds, forwardAdj, exclusiveSplitNodes(resolved));
  /** Nodes that can only start after some node of `stop` has completed: `stop` itself, an AND-join with
   *  ANY such producer, or any other node all of whose producers are such nodes. */
  const after = (stop: ReadonlySet<string>): Set<string> => {
    const out = new Set<string>(stop);
    for (let changed = true; changed; ) {
      changed = false;
      for (const id of nodeIds) {
        if (out.has(id)) continue;
        const ps = [...(prev.get(id) ?? [])];
        if (ps.length === 0) continue;
        const andJoin = ps.length > 1 && !mergeNodes.has(id);
        if (andJoin ? ps.some((p) => out.has(p)) : ps.every((p) => out.has(p))) {
          out.add(id);
          changed = true;
        }
      }
    }
    return out;
  };
  const reach = (start: string): Set<string> => {
    const seen = new Set<string>();
    const stack = [...(next.get(start) ?? [])];
    while (stack.length > 0) {
      const id = stack.pop();
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      for (const n of next.get(id) ?? []) stack.push(n);
    }
    return seen;
  };
  // Every node reachable from `start` along a path that does NOT pass through a node of `stop`: a
  // same-repo step reachable this way can run while A still holds (a default/parallel branch that
  // bypasses every releaser), so it can be blocked by a queued exclusive.
  const reachAvoiding = (start: string, stop: ReadonlySet<string>): Set<string> => {
    const seen = new Set<string>();
    const stack = [...(next.get(start) ?? [])];
    while (stack.length > 0) {
      const id = stack.pop();
      if (id === undefined || seen.has(id) || stop.has(id)) continue;
      seen.add(id);
      for (const n of next.get(id) ?? []) stack.push(n);
    }
    return seen;
  };
  const errors: { path: string; message: string }[] = [];
  for (const a of holdToEnd) {
    const repo = lockRepoByNodeId.get(a) ?? null;
    if (repo === null) continue;
    const lockKey = normaliseRepo(repo);
    const releasers = releasersOf.get(a) ?? [];
    // Gated behind a releaser: a node that cannot start until some releaser of A completed (incl. via a
    // mandatory AND-join) cannot run while A still holds, nor gate that releaser.
    const gated = after(new Set(releasers));
    const beforeRelease = reachAvoiding(a, gated);
    for (const [b, other] of lockRepoByNodeId) {
      if (b === a || other === null || normaliseRepo(other) !== lockKey) continue;
      const fromB = reach(b);
      // Fail closed (PR #1788 review): B (not upstream of A) deadlocks if it can run while A still holds —
      // reachable from A on a path bypassing every releaser (a default/parallel branch) — or if it can gate
      // ANY releaser (fan-in, or one of several parallel release paths).
      const blocking = !fromB.has(a) && !gated.has(b) && (beforeRelease.has(b) || releasers.some((c) => fromB.has(c)));
      if (!blocking) continue;
      errors.push({
        path: `nodes.${b}`,
        message:
          releasers.length === 0
            ? `repo-lock deadlock: agent step "${b}" locks ${repo} downstream of "${a}", which feeds a converge connector that does not enroll its PR, so "${a}" holds its ${repo} lock until the graph ends; a queued exclusive run would block "${b}" forever (issue #1372). Bind the connector to "${a}.pr", split the graph or target a different repository.`
            : `repo-lock deadlock: agent step "${b}" locks ${repo} and must finish before the converge connector that releases "${a}"'s ${repo} hold; a queued exclusive run would block "${b}" forever (issue #1372). Split the graph or target a different repository.`,
      });
    }
  }
  return errors;
}

/** The node-qualified repo-lock run key of a graph `agent` step (issue #1348) — the ONE derivation the
 * seed and the tests share. Scoped by the run key + element, so two steps of one graph hold separate
 * (shared) rows and never block each other. */
export function agentStepLockRunKey(runKey: string, element: string): string {
  return `${runKey}:${element}:lock`;
}

/** The result of compiling + preparing a graph for deployment: the content-addressed process id, the
 * deployable BPMN (base id rewritten), and the seeded `nodeInputs` map — everything `runDeliveryGraph`
 * needs, exposed separately so a caller can deploy/inspect without starting an instance. */
export interface PreparedDeliveryGraph {
  processDefinitionId: string;
  bpmn: string;
  nodeInputs: Record<string, NodeInput>;
  /** The per-run token this prepare resolved (`options.runKey` or a fresh random). Surfaced so
   *  `runDeliveryGraph` seeds the SAME value as a run-root process variable — the reconciliation
   *  handle a stale-claim relaunch matches a still-running original instance on (issue #852). */
  runKey: string;
  /** The resolved run-level node SLA (`isoDuration(options.nodeTimeout)`), surfaced so `runDeliveryGraph`
   *  seeds it as the run-root `runNodeTimeout` variable — the fallback a node's bounded-timeout
   *  ioMapping reads when its per-node `nodeInputs.<el>.timeout` is null, so a node released with no
   *  per-node timeout gets a real SLA instead of a zero-length timer that fires instantly (issue #872). */
  runNodeTimeout: string;
  /** How the deployed DI was laid out (issue #1005) — recorded on the run so a degraded diagram is visible. */
  layout: DeliveryLayoutInfo;
}

export type PrepareDeliveryResult =
  | { ok: true; prepared: PreparedDeliveryGraph }
  | { ok: false; errors: { path: string; message: string }[] };

/** A live delivery-graph run: the deployed definition + the started instance + the seed it ran with. */
export interface DeliveryRunHandle extends PreparedDeliveryGraph {
  processInstanceKey: string;
  /** The settings seeded on the started instance (issue #1059). */
  effective: EffectiveSettings;
}

export type RunDeliveryResult =
  | { ok: true; handle: DeliveryRunHandle }
  | { ok: false; errors: { path: string; message: string }[] };

/** Compile a graph and prepare it for deployment WITHOUT touching the engine: content-address its id,
 * rewrite the base process id, and build the `nodeInputs` seed. The deployable DEFINITION (the
 * content-addressed `processDefinitionId` and the `bpmn`) is deterministic — the same graph yields the
 * same id, which is what makes redeploy idempotent — because the gate scope lives in `nodeInputs`
 * (runtime instance variables), not in the BPMN. The default `runKey` is a fresh random per-run token,
 * so each call's `wait` `gateKey`s differ (two concurrent runs of the same graph never cross-correlate);
 * pass an explicit `runKey` for a reproducible seed. Returns the S1 compile errors verbatim for a
 * malformed graph. */
export async function prepareDeliveryGraph(
  graph: DeliveryGraph,
  options: DeliveryRunOptions = {},
): Promise<PrepareDeliveryResult> {
  const compiled = await compileDeliveryGraph(graph, options.layout);
  if (!compiled.ok) return { ok: false, errors: compiled.errors };

  const digest = deliveryGraphDigest(compiled.semanticBpmn);
  const processDefinitionId = `${DELIVERY_GRAPH_PROCESS_ID}-${digest}`;
  // Per-node repository isolation (#739): resolve each agent cell's EFFECTIVE repository/base (its own
  // declared `repository`/`baseBranch`, else the run-level fallback) and INJECT the flattened
  // `io.nanobpm.agentTask.*` envelope task headers onto each agent service task POST-digest, replacing
  // the compiler's digest-stable `__repoSpec` marker. This runs after `rewriteProcessId` and is a pure
  // string transform of the laid-out BPMN (the digest is taken over the pre-injection semantic model,
  // so the env-dependent `cloneTimeoutMs` and the run-level fallback never enter the content address).
  // Throws `RepoEnvelopeUnresolvedError` when some agent cell resolves to NO repository and the run is
  // not `repoless` — a loud launch failure, never a silent launch-dir share (#684/#729).
  const runKey = options.runKey?.trim() || randomUUID();
  // The agent cells' `branch.create` is suffixed with this run's key (issue #1175) so a later run of
  // the same graph never collides with a branch an earlier run left on the remote.
  // The execution scope (issue #1175): the run key for a fresh/unfinished run, a fresh scope for a
  // relaunch of a finished run. Generated branches AND agent enrollment dedupe keys derive from it, so a
  // finished run's relaunch never collides with the earlier execution's branch or delivered ledger row.
  const executionScope = options.branchScope?.trim() || freshBranchScope(runKey);
  const bpmn = injectPrReconcileSpecs(injectAgentRepoEnvelopes(rewriteProcessId(compiled.bpmn, processDefinitionId), graph, options, executionScope), graph, options, executionScope);
  // Normalize the run-level timeouts through isoDuration so a programmatic caller that bypasses the
  // OpenAPI/door validators cannot bake a malformed or lower-case duration into a BPMN timer FEEL —
  // isoDuration canonicalizes case and falls back to the default on a malformed/blank value.
  const timeouts = {
    nodeTimeout: isoDuration(options.nodeTimeout, DEFAULTS.nodeTimeout),
    probeTimeout: isoDuration(options.probeTimeout, DEFAULTS.probeTimeout),
    probePollEvery: isoDuration(options.probePollEvery, DEFAULTS.probePollEvery),
    escalationSlaTimeout: isoDuration(options.escalationSlaTimeout, DEFAULTS.escalationSlaTimeout),
    // Issue #1362: the agent steps' repo-lock drain bound, seeded per step in `nodeInputs.<el>.lock`.
    lockDrainTimeout: isoDuration(options.lockDrainTimeout, LOCK_DRAIN_TIMEOUT),
    escalationAssignee: options.escalationAssignee ?? null,
  };
  // Whether the run-level cadence is the built-in default (no valid dispatch override), so progress can
  // report default provenance from the seed rather than infer it from the duration (issue #1080).
  const probePollEveryDefaulted = isoDuration(options.probePollEvery, "") === "";
  const elementByNodeId = new Map(compiled.resolved.nodes.map((n) => [n.id, n.element]));
  // Required-emit subset per node (#761), derived from the SAME canonical `resolved.edges` the compiler's
  // `requiredEmitsByElement` gate uses — via the ONE shared {@link requiredEmitsByNodeId} derivation,
  // which also counts the converge/merge enrollment as a required consumer of `pr` (#962), so the
  // prompt can never omit a requirement the compiled gate enforces.
  const requiredByNodeId = requiredEmitsByNodeId(graph.nodes, compiled.resolved.edges);
  // Issue #1348: each agent step locks its EFFECTIVE repository (the SAME resolution the envelope
  // injection uses); a `repoless` run, or a cell with no usable repository, takes no lock.
  const lockRepoByNodeId = new Map<string, string | null>(
    resolveAgentNodeRepos(graph, options).map((r) => [r.nodeId, options.repoless !== true && isResolvableRepo(r.repository) ? r.repository : null]),
  );
  // Issue #1668: the repository a bare `#N` close resolves against — the step's EFFECTIVE repository
  // even on a `repoless` run (which takes no lock, but still claims the issue it closes).
  const claimRepoByNodeId = new Map<string, string | null>(resolveAgentNodeRepos(graph, options).map((r) => [r.nodeId, isResolvableRepo(r.repository) ? r.repository : null]));
  const holdToEnd = agentsFeedingConvergeConnector(graph);
  // Issue #1372: a converge connector releases its feeding steps' holds once its enrollment is durable.
  const lockRunKeyOfNode = (id: string) => agentStepLockRunKey(runKey, elementByNodeId.get(id) ?? id);
  const handoffLocks = convergeHandoffLocks(graph, holdToEnd, lockRepoByNodeId, lockRunKeyOfNode);
  const releasersOf = new Map<string, string[]>();
  for (const id of holdToEnd) {
    const key = lockRunKeyOfNode(id);
    releasersOf.set(id, [...handoffLocks].filter(([, ls]) => ls.some((l) => l.runKey === key)).map(([c]) => c));
  }
  const holdDeadlocks = holdToEndDeadlocks(graph, holdToEnd, lockRepoByNodeId, releasersOf);
  if (holdDeadlocks.length > 0) return { ok: false, errors: holdDeadlocks };
  const nodeFacts = deliveryNodeFacts(graph);
  const nodeInputs: Record<string, NodeInput> = {};
  for (const node of graph.nodes) {
    const element = elementByNodeId.get(node.id);
    if (element === undefined) continue; // unreachable — resolved covers every node — but keep total.
    nodeInputs[element] = buildNodeInput(node, {
      runKey,
      executionScope,
      element,
      ...timeouts,
      probePollEveryDefaulted,
      requiredEmits: requiredByNodeId.get(node.id) ?? EMPTY_REQUIRED_EMITS,
      skipNullable: skipNullableEmits(node, graph.nodes, compiled.resolved.edges, nodeFacts),
      lockRepo: lockRepoByNodeId.get(node.id) ?? null,
      lockHoldToEnd: holdToEnd.has(node.id),
      claimRepo: claimRepoByNodeId.get(node.id) ?? null,
      handoffLocks: handoffLocks.get(node.id),
      targetRepo: node.kind === "connector" && isConvergeTarget(String(node.connector?.target ?? "").trim()) ? convergeConnectorRepo(node.connector?.payload?.pr, (id) => lockRepoByNodeId.get(id) ?? null) : undefined,
      guardFacts: producerGuardFacts(node.id, compiled.resolved.edges, nodeFacts),
    });
    const seededInput = nodeInputs[element];
    if (node.kind === "agent" && options.activationGuidance && seededInput && "appendPrompt" in seededInput) {
      // Seeded once per delivery into the BASELINE `nodeInputs.<el>.appendPrompt`, so every retry of the
      // node re-derives the same prompt (stable exposure). Appended last: it never edits a contract.
      seededInput.appendPrompt += options.activationGuidance(node.id, lockRepoByNodeId.get(node.id) ?? null, element).text;
    }
  }
  seedReleasableClaims(Object.values(nodeInputs).flatMap((i) => ("claim" in i && i.claim ? [i.claim] : [])));
  return {
    ok: true,
    prepared: { processDefinitionId, bpmn, nodeInputs, runKey, runNodeTimeout: timeouts.nodeTimeout, layout: compiled.layout },
  };
}

/** Deploy + start a compiled graph as a running engine-native instance. Idempotent at the DEFINITION
 * level (content-addressed id — redeploying the same graph re-uses the definition); each call still
 * starts a fresh INSTANCE (a distinct run of that definition). Returns the run handle, or the compile
 * errors for a malformed graph (the engine is never touched in that case). */
export async function runDeliveryGraph(
  engine: Pick<EngineClient, "deployResources" | "createInstance">,
  graph: DeliveryGraph,
  options: DeliveryRunOptions = {},
): Promise<RunDeliveryResult> {
  const prep = await prepareDeliveryGraph(graph, options);
  if (!prep.ok) return prep;
  const { processDefinitionId } = prep.prepared;
  // The deployed BPMN carries this run's key in each agent cell's `branch.create` (issue #1175), and
  // `createInstance` starts the LATEST version of the definition — so deploy+create are serialised per
  // definition id: a concurrent run of the same graph can never slip its deploy in between ours and
  // start our instance on its branch names.
  return withDefinitionLock(processDefinitionId, () => deployAndStart(engine, prep.prepared, options));
}

const definitionLocks = new Map<string, Promise<unknown>>();

/** Run `fn` exclusively per process-definition id (an in-process promise chain), so a deploy and the
 * `createInstance` that must start THAT deployed version are atomic w.r.t. sibling runs (issue #1175). */
async function withDefinitionLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = definitionLocks.get(id) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  definitionLocks.set(id, settled);
  try {
    return await next;
  } finally {
    if (definitionLocks.get(id) === settled) definitionLocks.delete(id);
  }
}

async function deployAndStart(
  engine: Pick<EngineClient, "deployResources" | "createInstance">,
  prepared: PreparedDeliveryGraph,
  options: DeliveryRunOptions,
): Promise<RunDeliveryResult> {
  const { processDefinitionId, bpmn, nodeInputs, runKey, runNodeTimeout, layout } = prepared;
  await engine.deployResources([{ name: `${processDefinitionId}.bpmn`, content: bpmn, contentType: "application/xml" }]);
  // Per-node repository isolation (#739): the `io.nanobpm.agentTask.repository` envelope is now seeded
  // PER agent cell as a task header (injected into `bpmn` by `prepareDeliveryGraph` →
  // `injectAgentRepoEnvelopes`), NOT as a single run-root `createInstance` variable. A uniform run-root
  // variable would resolve to ONE repository for every cell (wrong for a cross-repo graph) AND — because
  // the harness lets a variable WIN over a header — would clobber each cell's per-node header. So NO
  // repository variable is seeded here; the resolution + loud-failure invariant (unresolved agent cell
  // on a non-`repoless` run) and the `repoless`/repo-base conflict guard all live in
  // `injectAgentRepoEnvelopes`, which the prepare step above already ran (throwing before deploy).
  //
  // `runKey` IS seeded as a run-root variable (unlike the repo envelope): it is the durable
  // reconciliation handle a stale-claim relaunch uses to find a still-running ORIGINAL instance of this
  // run before starting a second one (issue #852 review — thread deliveryGraphRun.ts:180). Every
  // instance of this content-addressed definition carries its run key, so
  // `searchProcessInstances({ processDefinitionId, state:"ACTIVE" })` + a `runKey` variable match
  // identifies the live duplicate a timeout-only reclaim cannot distinguish from a dead claim.
  const seeded = {
    nodeInputs,
    runKey,
    // Run-level node SLA fallback (issue #872): the bounded-timeout ioMapping reads this when a node's
    // per-node `nodeInputs.<el>.timeout` is null, so a node released without a per-node timeout gets a
    // real SLA instead of a null `=nodeTimeout` that fires the boundary timer instantly.
    runNodeTimeout,
    // Stage 0 transcript correlation (#543): the transcript-endpoint base every agent node's
    // completing worker appends its jobKey-scoped stream to, to emit `transcriptUrl` (see the agent
    // node ioMapping in deliveryGraphCompiler). Seeded once at the run root — the same value for
    // every node — and read down into each agent job via `=transcriptUrlBase`.
    [TRANSCRIPT_URL_BASE_VAR]: transcriptUrlBaseFor(),
    // Agent-task liveness SLA (issue #849): the compiled graph's per-node `=nodeTimeout` boundary
    // bounds a node's whole retry budget; this seeds the shared `agentSlaTimeout` knob so any
    // agent cell modelled with the fleet-wide SLA boundary resolves it too.
    agentSlaTimeout: AGENT_SLA_TIMEOUT,
    priority: options.priority ?? DEFAULT_PRIORITY,
    // Opt-in escalation steward (issue #889): seeded as a run-root variable so every node's
    // escalation (and the delivery-connector's `converge*` enrollment) inherits the opt-in. The
    // durable record the steward's eligibility reads is the `delivery_graph_runs` row (dispatch).
    autoResolveEscalations: options.autoResolveEscalations === true,
    autoResolveEscalationsSource: options.autoResolveEscalationsSource ?? "explicit",
    ...(options.escalationCandidateGroup?.trim() ? { escalationCandidateGroup: options.escalationCandidateGroup.trim() } : {}),
    // Seed the submitter assignee at the run root too (issue #1189) so agent / connector / wait-node
    // escalations inherit it, not only `human` nodes whose inputs copy it explicitly.
    ...(options.escalationAssignee?.trim() ? { escalationAssignee: options.escalationAssignee.trim() } : {}),
  };
  const { processInstanceKey } = await engine.createInstance({ processDefinitionId, variables: seeded });
  // The engine can yield a numeric key; `DeliveryRunHandle.processInstanceKey` is typed `string` and
  // downstream consumers expect a string — coerce (codebase-wide `String(...)` pattern, e.g. app/plan.ts).
  return {
    ok: true,
    handle: {
      processDefinitionId,
      bpmn,
      nodeInputs,
      runKey,
      runNodeTimeout,
      layout,
      processInstanceKey: String(processInstanceKey),
      effective: deriveEffectiveSettings(seeded),
    },
  };
}

/** Rewrite the compiled BPMN's base `bpmn:process` id to the content-addressed deploy id. The base id
 * appears exactly once as the process element's `id` attribute (element ids are `n<i>`/`gw*`/`Start`/
 * `End`, never the process id), and once more as the top-level `bpmndi:BPMNPlane`'s `bpmnElement`
 * reference back to that process (the diagram interchange the compiler now attaches, #440). Both must
 * move together, otherwise the deployed definition carries a DANGLING plane reference and renders
 * positionless — the very bug DI was added to fix. Nested sub-process planes reference `n<i>` element
 * ids, which are untouched. */
function rewriteProcessId(bpmn: string, processDefinitionId: string): string {
  return bpmn
    .replace(`id="${DELIVERY_GRAPH_PROCESS_ID}"`, `id="${processDefinitionId}"`)
    .replace(`bpmnElement="${DELIVERY_GRAPH_PROCESS_ID}"`, `bpmnElement="${processDefinitionId}"`);
}

/** The EFFECTIVE repository/base resolved for one delivery-graph `agent` cell (#739): its OWN declared
 * `repository`/`baseBranch`, falling back to the run-level dispatch value for either that it omits. */
export interface ResolvedAgentRepo {
  /** The agent node's id (for diagnostics / the unresolved-node error). */
  nodeId: string;
  /** The effective `owner/repo` — the node's declared `repository`, else the run-level fallback, else null. */
  repository: string | null;
  /** The effective base branch — the node's declared `baseBranch`, else the run-level fallback, else null. */
  baseBranch: string | null;
}

/** Trim a caller/authored string to a non-empty value or null (a blank/whitespace/absent field is "not
 * declared", so it falls back to the run level). */
function trimOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Resolve every `agent` node's EFFECTIVE repository + base (#739): the node's own declared
 * `repository`/`baseBranch` wins, else the run-level dispatch `repository`/`baseBranch` is the fallback
 * default. Non-agent nodes carry no repository, so they are excluded. This is the ONE resolution rule
 * the injection AND the unresolved-node invariant both derive from, so the two can never disagree on
 * what a cell resolves to. */
export function resolveAgentNodeRepos(graph: DeliveryGraph, options: Pick<DeliveryRunOptions, "repository" | "baseBranch">): ResolvedAgentRepo[] {
  const runRepo = trimOrNull(options.repository);
  const runBase = trimOrNull(options.baseBranch);
  const out: ResolvedAgentRepo[] = [];
  for (const node of graph.nodes) {
    if (node.kind !== "agent") continue;
    out.push({
      nodeId: node.id,
      repository: trimOrNull(node.agent.repository) ?? runRepo,
      baseBranch: trimOrNull(node.agent.baseBranch) ?? runBase,
    });
  }
  return out;
}

/** The ids of every `agent` node that resolves to NO usable repository (#739) — it declared none AND no
 * run-level fallback applies (or the resolved value is not a plain `owner/repo`). On a non-`repoless`
 * run these are the cells that would silently share the worker's launch dir, so the runner throws when
 * this is non-empty (issue #684/#729). A graph in which EVERY agent node resolves a repository (declared
 * or defaulted) is fully node-provisioned and needs neither a run-level repository nor `repoless`. */
export function unresolvedAgentRepoNodes(graph: DeliveryGraph, options: Pick<DeliveryRunOptions, "repository" | "baseBranch">): string[] {
  return resolveAgentNodeRepos(graph, options)
    .filter((r) => !isResolvableRepo(r.repository))
    .map((r) => r.nodeId);
}

/** Escape a scalar value for an XML double-quote attribute (the injected `<zeebe:header>` value). The
 * envelope values are URLs / `owner/repo` / `blob:none` / stringified booleans+numbers — none carry
 * XML-hostile characters — but escape defensively so the injected BPMN is always well-formed. */
function xmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Replace each `agent` service task's digest-stable `__repoSpec` marker task header (emitted by the
 * compiler, carrying the node's DECLARED `{ repository, baseBranch }`) with the flattened, EFFECTIVE
 * `io.nanobpm.agentTask.*` repository-isolation headers (#739) — the per-CELL channel the c8ctl harness
 * reads (headers ∪ variables). The effective repo/base is the marker's declared value, else the
 * run-level fallback in `options`. This is a PURE post-digest string transform of the laid-out BPMN
 * (the marker is env-free graph content in the digest; the injected `cloneTimeoutMs` + run-level
 * fallback are NOT), so the content address is unaffected.
 *
 * Invariants (issue #684/#729), enforced here so a run that cannot isolate fails LOUDLY before deploy:
 *   • `repoless: true` is mutually exclusive with a run-level `repository`/`baseBranch` — a caller that
 *     bypasses the dispatch door and passes both throws `RepoEnvelopeConflictError` (never silently
 *     disables isolation).
 *   • On a non-`repoless` run, ANY agent cell that resolves to no repository throws
 *     `RepoEnvelopeUnresolvedError` (never a silent launch-dir share).
 * On a `repoless` run every marker is stripped (no envelope — the conscious checkout-less opt-out). */
/** The deterministic, run-scoped isolation branch of an agent cell (issues #776/#1175) — the ONE
 * derivation the harness envelope's `branch.create` AND the post-push PR reconcile (#1201) share. */
export function agentCellBranch(nodeId: string | null, runKey: string): string | null {
  const derivedBranch = nodeId ? `feat/${nodeId}` : null;
  // Validate the node-derived ref, then scope it to this run (issue #1175).
  const scoped = derivedBranch !== null && isPlausibleBranchName(derivedBranch) ? runScopedBranch(derivedBranch, runKey) : null;
  return scoped !== null && isPlausibleBranchName(scoped) ? scoped : null;
}

/** Issue #1201: resolve each `__prReconcile.<field>:<nodeId>` literal the compiler emits on a cell's
 * post-push PR reconcile step into the cell's EFFECTIVE repo / base / run-scoped branch — the same
 * values the cell's harness envelope carries. A repoless run (or an unresolvable value) resolves to
 * the empty string, on which the reconcile passes the agent's result through unchanged. */
function injectPrReconcileSpecs(bpmn: string, graph: DeliveryGraph, options: DeliveryRunOptions, runKey: string): string {
  const repoless = options.repoless === true;
  const resolved = new Map(resolveAgentNodeRepos(graph, options).map((r) => [r.nodeId, r]));
  const re = new RegExp(`${PR_RECONCILE_PLACEHOLDER.replace(/[.]/g, "\\.")}\\.(${PR_RECONCILE_FIELDS.join("|")}):([A-Za-z_][A-Za-z0-9_.-]*)`, "g");
  return bpmn.replace(re, (_m, field: string, nodeId: string) => {
    const r = resolved.get(nodeId);
    if (repoless || r === undefined) return "";
    const value = field === "repo" ? r.repository : field === "base" ? r.baseBranch : agentCellBranch(nodeId, runKey);
    // Values are `owner/repo` / branch names; refuse anything that could break the FEEL string or XML.
    return value !== null && /^[A-Za-z0-9_./-]+$/.test(value) ? value : "";
  });
}

function injectAgentRepoEnvelopes(bpmn: string, graph: DeliveryGraph, options: DeliveryRunOptions, runKey: string): string {
  const repoless = options.repoless === true;
  const runRepo = trimOrNull(options.repository);
  const runBase = trimOrNull(options.baseBranch);
  if (repoless && (runRepo !== null || runBase !== null)) {
    throw new RepoEnvelopeConflictError(
      `repoless run also named repository=${JSON.stringify(runRepo)} baseBranch=${JSON.stringify(runBase)}`,
    );
  }
  if (!repoless) {
    const unresolved = unresolvedAgentRepoNodes(graph, options);
    if (unresolved.length > 0) {
      throw new RepoEnvelopeUnresolvedError(
        `agent node(s) resolve to no repository and the run is not repoless: ${unresolved.join(", ")} — ` +
          "declare each node's `repository`, supply a run-level `repository`/`baseBranch` fallback, or dispatch `repoless: true`",
      );
    }
  }
  const markerKey = AGENT_REPO_SPEC_HEADER.replace(/[.]/g, "\\.");
  // The compiler emits the marker as a single `<zeebe:taskHeaders>` block per agent task; match the whole
  // block (with its indentation) so a stripped cell leaves no empty `<zeebe:taskHeaders/>` behind.
  const blockRe = new RegExp(
    `([ \\t]*)<zeebe:taskHeaders>\\r?\\n[ \\t]*<zeebe:header key="${markerKey}" value=(?:'([^']*)'|"([^"]*)")\\s*/>\\r?\\n[ \\t]*</zeebe:taskHeaders>(\\r?\\n)`,
    "g",
  );
  return bpmn.replace(blockRe, (_full, indent: string, sq: string | undefined, dq: string | undefined, tail: string) => {
    const raw = sq ?? (dq ?? "").replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const declared: { nodeId?: string; repository: string | null; baseBranch: string | null } = JSON.parse(raw);
    // `repoless` → strip the block entirely (no isolation envelope, the launch-dir fallback).
    if (repoless) return "";
    const effRepo = trimOrNull(declared.repository) ?? runRepo;
    const effBase = trimOrNull(declared.baseBranch) ?? runBase;
    // The deterministic per-node isolation branch (issue #776): the harness cuts `feat/<node.id>` itself
    // so a cell can never leave its agent committing on the checked-out base branch (a non-ff push that
    // strands the run — job 20974). The node id rides the marker so it survives into this
    // per-block rewrite; delivery-graph agent cells are single-instance, so the static per-node branch
    // never collides across siblings. Omitted when the marker predates the id (a blank id degrades to the
    // pre-#776 agent-cuts-its-own-branch behaviour rather than an ill-formed `feat/`).
    // A graph node id is only constrained by `^[A-Za-z_][A-Za-z0-9_.-]*$` (deliveryGraph.ts), which is
    // laxer than git's ref rules: ids like `a..b`, `a.`, or `a.lock` pass id validation yet produce an
    // ill-formed `feat/...` ref the harness cannot create — turning the isolation guarantee into a
    // launch/checkout failure. Validate the DERIVED branch with the same `isPlausibleBranchName` gate the
    // dispatch doors use and degrade to null (the pre-#776 agent-cuts-its-own-branch behaviour) rather
    // than emit an unusable branch.create.
    const branchCreate = agentCellBranch(trimOrNull(declared.nodeId), runKey);
    // The unresolved invariant above guarantees a resolvable repo here on a non-repoless run.
    const envelope = agentNodeRepoEnvelope(effRepo ?? "", effBase, branchCreate);
    const flat = flattenAgentTaskEnvelope(envelope);
    const headerLines = Object.entries(flat).map(([k, v]) => `${indent}  <zeebe:header key="${xmlAttr(k)}" value="${xmlAttr(v)}" />`);
    if (headerLines.length === 0) return "";
    return `${indent}<zeebe:taskHeaders>\n${headerLines.join("\n")}\n${indent}</zeebe:taskHeaders>${tail}`;
  });
}

/** The idempotency preflight prepended to EVERY `agent` node's `appendPrompt` (issue #551). A delivery
 * agent node dispatches a raw `senior:feature` job with no `feature_runs` idempotency row and no
 * PR-existence guard, and the job carries retries — so an idle/timeout re-dispatch hands the SAME
 * "implement #N" prompt to another worker, who (in a fresh worktree, blind to the first) opens a SECOND
 * PR on the same issue. That is exactly how instance 43077's node n0 (`Magikcraft/nano-bpm#977`) spawned
 * the #979/#980 duplicate. The advisory AGENTS.md claim protocol did not prevent it because nothing tells
 * the *agent* to look first. This block does: a preflight that makes the agent **adopt-and-report** an
 * existing PR instead of opening a duplicate. Adopt-and-report (not "escalate") because a delivery agent
 * node has NO in-band escalate route — an in-flight agent can only complete (job done) or fail (which
 * raises an incident, the stuck state we are avoiding); adopting completes the completion-barrier node
 * cleanly, with no duplicate and no incident. Fixed wording (no derived data), so identical graphs still
 * compile+seed deterministically; it is unconditional because every agent node that opens a PR is exposed
 * to the same re-dispatch race. This is an advisory guard — the categorical fix (an engine-level
 * preflight guard, or routing the node through the idempotent feature cell) is tracked as a follow-up. */
export function renderIdempotencyPreamble(): string {
  return [
    "## Idempotency preflight (delivery graph) — check BEFORE you implement",
    "",
    "This node may be re-dispatched (a retry after a timeout) or run in parallel with another worker.",
    "BEFORE you write ANY code, confirm nobody is already delivering the issue you were asked to implement:",
    "",
    "1. Read that issue's comments for an existing **claim** (a comment beginning `Claimed —`, an",
    "   assignee, or a referenced in-progress branch/worktree).",
    "2. List the repository's OPEN pull requests for one that already references the issue (a `Closes",
    "   #N`, the issue number in its title/body, or a branch named for it).",
    "",
    "If an existing claim OR an open PR already covers this issue, DO NOT open a second PR — a duplicate",
    "PR is a defect: it splits review and collides in the same files. But an existing PR counts as done",
    "ONLY if it ALREADY meets this node's goal / acceptance criteria (e.g. it already pins the target",
    "version this node is asked to adopt). \"A matching PR exists\" is NOT \"the goal is met\".",
    "",
    "- **The existing PR already meets the goal** → adopt and report: complete WITHOUT changes, put the",
    "  existing PR in your `pr` field (a URL or `owner/repo#N`), set `adopted: true` and `goalMet: true`,",
    "  complete with your normal success status, and name the adopted PR in your `summary`.",
    "- **The existing PR is stale or partial** → CONTINUE it ONLY if you own it: the claim is yours, an",
    "  explicit ownership handoff names you, or the prior claim is verifiably inactive (no live claimant",
    "  still implementing it). Then check out its branch, bring it forward to meet the goal, commit, and",
    "  push to that branch. Report `pr` (the existing PR), `adopted: true`, `pushed: true`,",
    "  `goalMet: true`. Never return a stale PR unchanged.",
    "- **Another claimant may still be active on it** → do NOT touch its branch (two agents pushing one",
    "  branch collide): set `goalMet: false`, explain the live claim in `summary`/`question`, and escalate.",
    "- **You cannot bring it forward** → set `goalMet: false` and explain in `summary`/`question`; the",
    "  node then escalates to a human instead of completing.",
    "",
    "An adopted PR reported with `pushed: false` and without `goalMet: true` does NOT complete the node —",
    "it escalates.",
    "",
    "Only implement — and open your own PR — when NO claim and NO open PR exist for the issue.",
    "",
    "---",
    "",
    "",
  ].join("\n");
}


/** The CI-wait contract prepended (after the idempotency preflight) to EVERY `agent` node's
 * `appendPrompt` (issue #1087). A graph agent that queued its PR (e.g. `@mergifyio queue`) and then ran a
 * bare `gh pr checks --watch` deadlocked until its SLA expired: `--watch` returns only once EVERY check
 * finishes, and a merge-queue check (`Mergify Merge Queue`) stays pending until the PR merges — which a
 * failed required check prevents. The class is "wait for ALL checks to finish"; this block forbids it and
 * prescribes "first failure OR all required passed". Fixed wording, so compilation stays deterministic. */
export function renderCiWaitContract(): string {
  return [
    "## Waiting on CI — never block on ALL checks",
    "",
    "Do NOT run a bare `gh pr checks --watch`: it returns only when EVERY check finishes, and a merge-queue",
    "check (e.g. `Mergify Merge Queue`) stays pending until the PR merges — so after any failure it never",
    "returns and you hang until your SLA expires. Hand CI off ONLY when this node is enrolled in a",
    "convergence/merge loop (or a downstream node owns it) and your completion criteria allow it: then, once",
    "your PR is open (and queued, if required), report it and let that loop own CI. Otherwise you own CI: wait,",
    "but exit on the FIRST failure or once all REQUIRED checks pass, ignoring merge-queue checks —",
    "`gh pr checks <n> --required --watch --fail-fast` — then fix the failure, push, and re-queue.",
    "",
    "---",
    "",
    "",
  ].join("\n");
}

/** Render the classifier-emit contract appended to an `agent` node's `appendPrompt` (issue #506) — the
 * instruction that turns a declared `emits[]` into completion variables a downstream guarded split (S7)
 * can route on. A `senior:*` fleet agent completes with the Output-contract envelope (`status`,
 * `summary`, `pr`, …); the delivery output ioMapping instead publishes the engine variable named exactly
 * after each fact (`factSourceVar` → `fact.name`), so the agent must ALSO return each declared fact as a
 * TOP-LEVEL field of that same result JSON. This block tells it so, deriving entirely from the node's
 * declared `emits` (no second source of truth). Empty for a no-emit node → the prompt is unchanged, so a
 * plain implementation node behaves exactly as before. Deterministic: fixed wording, facts in declared
 * order, so identical graphs still compile+seed byte-identically. */
export function renderEmitContract(emits: readonly DeliveryFact[]): string {
  if (emits.length === 0) return "";
  const facts = emits.map((f) => `- \`${f.name}\` (${f.type})${f.description ? ` — ${f.description}` : ""}`);
  return [
    "",
    "",
    "---",
    "",
    "## Classifier emit contract (delivery graph)",
    "",
    "This node is a PRODUCER in a delivery graph: a downstream **guarded split** routes on the typed",
    "fact(s) below. In ADDITION to your normal result fields (`status`, `summary`, `pr`, …), the",
    "structured result you write to `AGENT_RESULT_FILE` MUST include these TOP-LEVEL fields, each a",
    "bare scalar of the declared type:",
    "",
    ...facts,
    "",
    "The value you return for each fact IS the routing decision — a downstream edge fires only when the",
    "fact equals a specific literal, otherwise the graph takes the `default` (else) branch. If you",
    "genuinely cannot determine a fact, OMIT it (the default branch is taken) rather than guessing.",
  ].join("\n");
}


/** Per-status semantics for the producer-completion contract (#760). Keyed by the SAME status strings
 * as {@link AGENT_TERMINAL_SUCCESS_STATUSES} so the rendered bullets are DERIVED from the single source
 * of truth: {@link renderProducerContract} iterates the allowlist and emits a bullet for EVERY status,
 * failing fast if any allowlisted status has no entry here. Removing a status from the allowlist drops
 * its bullet; adding one WITHOUT documenting its semantics here is a build/boot-time error (not a
 * silently under-explained prompt) — so the surfaced list and the allowlist can never drift. */
const PRODUCER_STATUS_SEMANTICS: Readonly<Record<string, string>> = {
  opened: "you opened OR adopted a PR (return it in your `pr` emit if this node declares one)",
  done: "the work completed with no PR to open",
  skipped: "there was genuinely nothing to do",
  // Issue #932: the unambiguous AFFIRMATIVE-COMPLETION aliases agents actually self-report. They are
  // full terminal-success statuses (normalised at the gate), documented here so the prompt and the
  // gate accept the SAME vocabulary — an agent told only `done`/`opened`/`skipped` keeps inventing
  // `completed` and parking good work on a human escalation.
  completed: "an alias of `done`/`opened` — the work fully completed (with its required emits populated)",
  succeeded: "an alias of `done`/`opened` — the work fully succeeded (with its required emits populated)",
  success: "an alias of `done`/`opened` — the work fully succeeded (with its required emits populated)",
};

/** Render the producer-completion contract auto-injected into EVERY `agent` node's `appendPrompt`
 * (issue #760) — the missing THIRD contract block alongside {@link renderIdempotencyPreamble} (#551)
 * and {@link renderEmitContract} (#506). The #731 producer gate (`app/deliveryGraphCompiler.ts`) only
 * routes a completion onward when its self-reported `status` is one of `AGENT_TERMINAL_SUCCESS_STATUSES`
 * AND every required emit is non-null; before this block that vocabulary lived ONLY in the gate, so a
 * correctly-finished agent that self-reported an out-of-vocabulary `status` (e.g. `"success"`) was
 * parked on a `__contract` escalation despite good work (instance 15697). This block hands the agent the
 * same vocabulary through its sole steering channel, DERIVED from `AGENT_TERMINAL_SUCCESS_STATUSES` (and
 * the node's REQUIRED emits) so the gate and the prompt cannot drift — changing the allowlist changes
 * this block. Deterministic: fixed wording, statuses + emit names in declared order, so identical graphs
 * still compile+seed byte-identically. Unconditional — a no-emit node still gets the status block (the
 * gate applies to it too); only the required-emit sentence is elided when there are none.
 *
 * `requiredEmits` is the subset of the node's declared `emits` the #731 gate actually gates on — those
 * consumed downstream as a REQUIRED DATA DEPENDENCY (threaded on a fact-qualified `from: "<node>.<fact>"`
 * edge), derived from the SAME `requiredEmitsByElement` source the compiler's proceed-condition uses
 * (see `prepareDeliveryGraph`). It deliberately EXCLUDES a routing-only fact (named only in an edge
 * `when` guard) — the gate leaves those optional (omit ⇒ default branch), and the classifier-emit
 * contract already tells the agent to omit an undecidable routing fact. Listing every DECLARED emit
 * here instead would contradict that guidance and push agents to guess values that should stay
 * optional (#761). */
/** Illustrative out-of-vocabulary statuses named in the producer contract's rejection sentence. Always
 * filtered against `AGENT_TERMINAL_SUCCESS_STATUSES` at render time, so an example that later becomes an
 * accepted alias silently drops out instead of contradicting the accepted list. */
const PRODUCER_REJECTED_STATUS_EXAMPLES: readonly string[] = ["in_progress", "failed", "partial", "success"];

export function renderProducerContract(requiredEmits: readonly DeliveryFact[], skipNullable: readonly DeliveryFact[] = [], skipRequiredRouting: readonly DeliveryFact[] = []): string {
  const list = AGENT_TERMINAL_SUCCESS_STATUSES.map((s) => `\`${s}\``).join(", ");
  const semantics = AGENT_TERMINAL_SUCCESS_STATUSES.map((s) => {
    const doc = PRODUCER_STATUS_SEMANTICS[s];
    if (doc === undefined) {
      throw new Error(
        `renderProducerContract: allowlisted status "${s}" has no PRODUCER_STATUS_SEMANTICS entry — ` +
          "document its semantics so the producer-contract prompt and AGENT_TERMINAL_SUCCESS_STATUSES cannot drift.",
      );
    }
    return `- \`${s}\` — ${doc}.`;
  });
  // Rejection examples are FILTERED against the allowlist so the prompt can never present one status as
  // both accepted and forbidden (PR #934 review: `success` became an alias but stayed an example).
  const rejected = PRODUCER_REJECTED_STATUS_EXAMPLES.filter((s) => !AGENT_TERMINAL_SUCCESS_STATUSES.includes(s))
    .map((s) => `\`${s}\``)
    .join("/");
  const lines = [
    "",
    "",
    "---",
    "",
    "## Producer completion contract (delivery graph)",
    "",
    "This node is a PRODUCER in a delivery graph: a completion barrier gates your result before it can",
    "route to a downstream consumer. The structured result you write to `AGENT_RESULT_FILE` MUST end",
    `with a \`status\` field that is one of the terminal-success values ${list}:`,
    "",
    ...semantics,
    "",
    `Any \`status\` OUTSIDE ${list} — including a free-form ${rejected} — parks the`,
    "run on a human escalation (the gate is fail-closed), EVEN when your underlying work was correct. So",
    "do not invent a status: report exactly one of the allowlisted values above.",
  ];
  if (requiredEmits.length > 0) {
    lines.push(
      "",
      "AND every emit a downstream node requires must be populated non-null before your result routes",
      "onward — populate each of these top-level fields:",
      "",
      ...requiredEmits.map((f) => `- \`${f.name}\``),
    );
    // Issue #1028 (PR #1302 review): mirror the gate's skip exemption EXACTLY (same `skipNullableEmits`
    // source), so the agent is never told to fabricate a value the gate would accept as null.
    if (skipNullable.length > 0) {
      lines.push(
        "",
        `Exception — ONLY when your \`status\` is \`skipped\` (nothing to do, so no PR was opened), you may`,
        "return these as `null` (or omit them); every OTHER status must populate them non-null:",
        "",
        ...skipNullable.map((f) => `- \`${f.name}\``),
      );
    }
  }
  // Issue #1402: a routing fact this node's outgoing guards split on is optional on a normal outcome
  // (omit ⇒ default branch), but the gate REQUIRES it non-null on a `skipped` outcome (a null guard fact
  // strands a skipped run at the split). Name exactly those facts — derived from the SAME
  // `producerGuardFacts` source the compiled gate uses — so a skipping agent is never parked on a
  // producer-contract escalation for a field the prompt never asked for.
  if (skipRequiredRouting.length > 0) {
    lines.push(
      "",
      `When your \`status\` is \`skipped\`, you MUST still populate these routing facts non-null (a skip`,
      "does NOT exempt them — the graph cannot route a skipped result without them):",
      "",
      ...skipRequiredRouting.map((f) => `- \`${f.name}\``),
    );
  }
  return lines.join("\n");
}


/** Build the `nodeInputs.<element>` seed for one node, per its kind — the exact fields the compiled
 * subProcess ioMapping pulls. Total over the closed kind set. */
function buildNodeInput(
  node: DeliveryNode,
  ctx: { runKey: string; executionScope: string; element: string; nodeTimeout: string; probeTimeout: string; probePollEvery: string; probePollEveryDefaulted: boolean; escalationSlaTimeout: string; lockDrainTimeout?: string; escalationAssignee: string | null; requiredEmits: ReadonlySet<string>; skipNullable?: ReadonlySet<string>; lockRepo?: string | null; lockHoldToEnd?: boolean; handoffLocks?: HandoffLock[]; targetRepo?: string | null; guardFacts?: ReadonlySet<string>; claimRepo?: string | null },
): NodeInput {
  switch (node.kind) {
    case "agent": {
      // Classifier-emit contract (issue #506). A `senior:*` fleet agent's real completion is the
      // Output-contract envelope (`{ status, summary, pr, … }`) — it does NOT return a bare fact, so a
      // node's declared `emits` would never appear and a downstream GUARDED split (S7) could only ever
      // take its `default` branch. Close the gap the same way `factSourceVar` already reads it: the
      // output ioMapping publishes the engine variable named exactly after each fact, so the agent must
      // return `{ <fact>: <value> }` AS A TOP-LEVEL field of its result JSON (the same channel that
      // carries `status`/`summary`/`pr`). The agent only knows to do this if it is TOLD — so the
      // declared emits are rendered into the node's `appendPrompt` (its sole steering channel; the
      // delivery agent node carries no base-prompt resource), keeping `emits` the single source of
      // truth. A no-emit node appends nothing, so a plain implementation node is unchanged.
      const basePrompt = node.agent.prompt ?? "";
      const emits = Array.isArray(node.emits) ? node.emits.map((f) => ({ ...f })) : [];
      // The classifier-emit contract lists ALL declared emits (the agent returns each fact it can, and
      // OMITS an undecidable routing fact). The producer contract's required-emit sentence instead lists
      // only the subset the #731 gate fails closed on — the facts consumed downstream as a required data
      // dependency (`ctx.requiredEmits`) — so it never contradicts the emit contract by demanding a
      // routing-only fact be non-null (#761).
      const requiredEmits = emits.filter((f) => ctx.requiredEmits.has(f.name));
      // Issue #962: the first-class `converge`/`merge` completion policy lowers (in the compiler) to an
      // in-body enrollment task running the `pr.delivery-connector` worker. Seed the connector config
      // that task reads — the SAME `target`/`dedupeKey` names an authored connector node seeds — with
      // the target DERIVED from the ONE canonical flag→target mapping ({@link agentEnrollmentTarget},
      // shared with the compiler so seed and element can never drift) and a run-unique dedupe key
      // (`<executionScope>:<element>:enrollment` — the run key, or a finished run relaunch's fresh scope), so a re-run of the same content-addressed graph enrolls
      // afresh while an at-least-once job redelivery collapses onto the one ledger row. The enrollment
      // inherits the run's escalation-steward opt-in the same way an authored converge connector does
      // (the worker resolves it from the durable `delivery_graph_runs` row, issue #889).
      const enrollmentTarget = agentEnrollmentTarget(node.agent);
      const enrollment = enrollmentTarget !== null ? { enrollment: { target: enrollmentTarget, dedupeKey: `${ctx.executionScope}:${ctx.element}:enrollment`, runKey: ctx.runKey } } : {};
      const agentTimeout = isoDuration(node.agent.timeout, ctx.nodeTimeout);
      return { jobType: node.agent.jobType, appendPrompt: renderIdempotencyPreamble() + renderCiWaitContract() + basePrompt + renderEmitContract(emits) + renderProducerContract(requiredEmits, requiredEmits.filter((f) => ctx.skipNullable?.has(f.name) === true), emits.filter((f) => ctx.guardFacts?.has(f.name) === true && !ctx.requiredEmits.has(f.name))) + renderPushContract() + renderFrictionNotes() + renderPublicArtefactHygiene(), timeout: agentTimeout, slaCheckEvery: agentSlaCheckEvery(agentTimeout), queueWait: agentQueueWait(agentTimeout), lock: { repo: ctx.lockRepo ?? null, runKey: agentStepLockRunKey(ctx.runKey, ctx.element), holdToEnd: ctx.lockHoldToEnd === true, drainTimeout: isoDuration(ctx.lockDrainTimeout, LOCK_DRAIN_TIMEOUT) }, ...agentStepClaim(basePrompt, ctx.claimRepo ?? ctx.lockRepo, ctx.runKey, ctx.element), ...enrollment };
    }
    case "wait": {
      const probe = parseProbe(node.wait, { allowLateBoundTarget: true });
      // Only a VALID, positive per-node budget overrides the run level. Match the `>= 1` predicate
      // `readinessTimeout`/`readinessPollEvery` apply internally, rather than a bare JS-truthiness
      // check on `poll.timeoutMs`/`everyMs`: a negative (`-1`) value is truthy, so a truthiness gate
      // would route to `readinessTimeout(probe, {})`, which then rejects it (`< 1`) and — because
      // `env` is `{}` — falls back to the *built-in* default (PT30M / DEFAULT_EVERY_MS), silently
      // discarding the run/dispatch override in `ctx.*`. Gating on the same validity predicate here
      // makes an invalid per-node value fall through to `ctx.probeTimeout`/`ctx.probePollEvery`.
      const declaredTimeout = typeof probe.poll?.timeoutMs === "number" && probe.poll.timeoutMs >= 1;
      const declaredEvery = typeof probe.poll?.everyMs === "number" && probe.poll.everyMs >= 1;
      return {
        gateKey: `${ctx.runKey}:${ctx.element}`,
        probe: node.wait,
        // Per-node escalation boundary (#462): a `wait` node's declared `poll.timeoutMs` drives its
        // compiled `=probeTimeout` bound, mirroring the `everyMs → probePollEvery` override below —
        // otherwise a node's poll budget is honored for the interval but silently ignored for the
        // boundary (a 7-day gate escalated at the 30-minute run default). Falls back to the run-level
        // `ctx.probeTimeout` (which itself honors the dispatch override / default) when undeclared.
        probeTimeout: declaredTimeout ? readinessTimeout(probe, {}) : ctx.probeTimeout,
        probePollEvery: declaredEvery ? readinessPollEvery(probe, {}) : ctx.probePollEvery,
        probePollEveryDefaulted: !declaredEvery && ctx.probePollEveryDefaulted,
      };
    }
    case "human":
      return {
        escalationSlaTimeout: ctx.escalationSlaTimeout,
        escalationAssignee: ctx.escalationAssignee,
        // Seed the authored instruction, node identity, and declared emits so the human user-task's
        // form can render its "now do X" prompt, name the parked node, and label/hide its emit field
        // (issue #499 — the generic form otherwise renders contextless). `emits` stays the single
        // source of truth: the compiled ioMapping derives the emit label/mode from it in FEEL.
        // REDACT the prompt: this seeds `nodeInputs.<el>.prompt`, rendered in the delivery-human form's
        // read-only `prompt` textarea (`delivery-human-{ack,publish}.form`) to whoever opens the task —
        // a DISPLAY surface, not a functional value (the functional outputs are the emit/resolvedArtifact
        // fields). So it gets the SAME embedded-credential redaction the operator-facing compile PREVIEW
        // already applies (buildHumanNodes), closing the runtime leak where a credential-bearing
        // instruction would expose its secret in the parked task's form (issue #778 review — thread
        // deliveryGraphCompiler.ts:826). `redactFreeText` is a no-op for a credential-free prompt.
        prompt: redactFreeText(node.human?.prompt ?? ""),
        nodeId: node.id ?? ctx.element,
        emits: Array.isArray(node.emits) ? node.emits.map((f) => ({ ...f })) : [],
      };
    case "connector":
      return {
        target: node.connector.target,
        dedupeKey: node.connector.dedupeKey ?? null,
        payload: node.connector.payload ?? null,
        timeout: isoDuration(node.connector.timeout, ctx.nodeTimeout),
        ...(ctx.handoffLocks && ctx.handoffLocks.length > 0 ? { handoffLocks: ctx.handoffLocks } : {}),
        ...(ctx.targetRepo !== undefined ? { targetRepo: ctx.targetRepo } : {}),
      };
    default:
      return assertNever(node, "buildNodeInput");
  }
}

/** One step of a staged delivery graph as an operator reviews it before dispatch (issue #989). */
export interface DeliveryStepSummary {
  id: string;
  /** The node kind from the closed allowlist (agent / wait / human / connector). */
  kind: DeliveryNode["kind"];
  /** A finer type: the agent job type, `wait:<probe kind>`, `human`, or the connector target
   *  (e.g. `converge`, `converge-merge`). */
  type: string;
  /** What the step acts on: the agent repository, the wait/connector target (issue/PR/epic), or null. */
  target: string | null;
  /** The upstream endpoints this step waits on (`<nodeId>` or `<nodeId>.<fact>`). */
  dependsOn: string[];
  /** The guard on each incoming guarded edge, rendered `<fact> == <value>` (or `default`). */
  gate: string | null;
  /** The effective time limit (ISO-8601) at the run defaults — a dispatch-time override replaces the
   *  run defaults for steps that do not declare their own. */
  timeLimit: string | null;
  /** True when `timeLimit` is the run default rather than declared on the node. */
  timeLimitDefaulted: boolean;
  /** Wait steps: what happens when the time limit elapses (escalate / continue / fail). */
  onTimeout: string | null;
  /** Agent steps: hand the opened PR to the convergence loop. */
  converge: boolean;
  /** Agent steps: drive the merge loop after convergence. */
  autoMerge: boolean;
  /** Why this step would fail at runtime (e.g. a wait probe `parseProbe` rejects), else null — a
   *  read projection reports it rather than failing the whole review. */
  problem: string | null;
}

/** Summarise each node of a delivery graph for pre-dispatch review (issue #989). Derives the time
 *  limits from the SAME defaults + per-kind rules {@link buildNodeInput} seeds, so what the operator
 *  reads is what dispatch would run (at the run defaults). Pure. */
export function summarizeDeliverySteps(graph: DeliveryGraph): DeliveryStepSummary[] {
  const edges = graph.edges ?? [];
  return graph.nodes.map((node): DeliveryStepSummary => {
    const incoming = edges.filter((e) => e.to === node.id);
    // Render a guard's `equals` literal through the SAME redactor every other display field uses
    // (agent repository, wait target, connector target/pr): a string literal may embed a credential
    // (`https://user:pass@host/path?token=…`) and the gate field is operator-facing output. Display
    // redaction ONLY — the stored graph and the executable comparison keep the verbatim value.
    const guards = incoming
      .map((e) =>
        e.when !== undefined
          ? `${e.when} == ${JSON.stringify(typeof e.equals === "string" ? redactConnectorValue(e.equals) : e.equals)}`
          : e.default === true
            ? "default"
            : null,
      )
      .filter((g): g is string => g !== null);
    const base = {
      id: node.id,
      kind: node.kind,
      dependsOn: incoming.map((e) => e.from),
      gate: guards.length > 0 ? guards.join("; ") : null,
      onTimeout: null,
      converge: false,
      autoMerge: false,
      problem: null,
    };
    switch (node.kind) {
      case "agent": {
        const policy = agentEnrollmentTarget(node.agent);
        const declared = typeof node.agent.timeout === "string" && node.agent.timeout.trim() !== "";
        return {
          ...base,
          type: node.agent.jobType,
          target: node.agent.repository !== undefined ? redactConnectorValue(node.agent.repository) : null,
          timeLimit: isoDuration(node.agent.timeout, DEFAULTS.nodeTimeout),
          timeLimitDefaulted: !declared,
          converge: policy !== null,
          autoMerge: node.agent.merge === true,
        };
      }
      case "wait": {
        // Display ONLY the redacted target (a command probe or URL may embed a secret) — the SAME
        // redactor the compiler's preview uses. Staging validation does not run parseProbe, so a staged
        // probe can still be invalid: report it on the step rather than failing the whole read.
        const shown = { ...base, type: `wait:${redactConnectorValue(node.wait.kind)}`, target: redactProbeTargetForDisplay(node.wait), onTimeout: node.wait.onTimeout ?? "escalate" };
        let probe: ReturnType<typeof parseProbe>;
        try {
          probe = parseProbe(node.wait, { allowLateBoundTarget: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ...shown, timeLimit: DEFAULTS.probeTimeout, timeLimitDefaulted: true, problem: redactFreeText(msg) };
        }
        const declared = typeof probe.poll?.timeoutMs === "number" && probe.poll.timeoutMs >= 1;
        return {
          ...shown,
          timeLimit: declared ? readinessTimeout(probe, {}) : DEFAULTS.probeTimeout,
          timeLimitDefaulted: !declared,
        };
      }
      case "human":
        return { ...base, type: "human", target: resolveHumanForm(node).formKey ?? GENERIC_HUMAN_FORM, timeLimit: DEFAULTS.escalationSlaTimeout, timeLimitDefaulted: true };
      case "connector": {
        const declared = typeof node.connector.timeout === "string" && node.connector.timeout.trim() !== "";
        const pr = node.connector.payload && typeof node.connector.payload === "object" && "pr" in node.connector.payload ? node.connector.payload.pr : undefined;
        return {
          ...base,
          type: redactConnectorValue(node.connector.target),
          target: typeof pr === "string" ? redactConnectorValue(pr.trim()) : null,
          timeLimit: isoDuration(node.connector.timeout, DEFAULTS.nodeTimeout),
          timeLimitDefaulted: !declared,
        };
      }
      default:
        return assertNever(node, "summarizeDeliverySteps");
    }
  });
}

/** Issue #1020/#2003: the agent node's queue-wait threshold — the ONE agent queue limit
 * (`NANO_PR_AGENT_QUEUE_LIMIT`, `agentQueueLimit`), raised to the next HALF-tick of the work-SLA check
 * cadence (`k·every + every/2`, the first such point at or after the limit). Once a
 * never-activated job has waited this long, the node raises a non-cancelling capacity alert; the node is
 * the only escalation owner (the watchdog skips delivery nodes' queue budget).
 * The half-tick offset keeps the queue-wait timer off every `slaCheckEvery` tick, where the SLA check
 * whose verdict interrupts `<el>_work` would otherwise cancel the queue check's job mid-flight. An
 * invalid `timeout` ticks at {@link AGENT_SLA_CHECK_MAX_INTERVAL}. */
export function agentQueueWait(timeout: string, limit: string = agentQueueLimit()): string {
  // Whole seconds: the durations parse to whole seconds and the timer is rendered in them.
  const queue = Math.ceil(isoDurationToMs(limit, "PT0S") / 1000);
  const every = Math.max(1, Math.round(isoDurationToMs(agentSlaCheckEvery(timeout), AGENT_SLA_CHECK_MAX_INTERVAL) / 1000));
  // Anchored on the tick grid, not on the (independently configured) limit, so no limit/cadence pair lands on a tick.
  const half = Math.ceil(every / 2);
  const k = Math.max(0, Math.ceil((queue - half) / every));
  return `PT${k * every + half}S`;
}

/** The agent work-SLA check cadence (issue #1016 review): the node's resolved timeout, capped at
 * {@link AGENT_SLA_CHECK_MAX_INTERVAL}, so an SLA overrun is detected within that interval regardless of
 * when the job activated relative to a check tick. */
export function agentSlaCheckEvery(timeout: string): string {
  const ms = isoDurationToMs(timeout, AGENT_SLA_CHECK_MAX_INTERVAL);
  // Below two seconds the whole-second half-tick of `agentQueueWait` would coincide with a tick, so the
  // cadence has a two-second floor (an overrun is then seen at most one second later).
  if (ms > 0 && ms < 2000) return "PT2S";
  // A zero (or non-positive) cadence would re-fire immediately — fall back to the positive cap.
  return ms > 0 && ms <= isoDurationToMs(AGENT_SLA_CHECK_MAX_INTERVAL, AGENT_SLA_CHECK_MAX_INTERVAL)
    ? timeout
    : AGENT_SLA_CHECK_MAX_INTERVAL;
}

/** A fresh (never-relaunched) run's branch scope (issue #1175). The run key verbatim — unless it starts with
 * `[`, in which case it is wrapped as the ONE-element JSON array `JSON.stringify([runKey])`. Relaunch scopes
 * are always TWO-element arrays and fresh scopes never otherwise start with `[`, so the two domains are
 * disjoint: an explicit key like `["rk","1"]` can never collide with the relaunch of `rk` from `1`. */
export function freshBranchScope(runKey: string): string {
  return runKey.startsWith("[") ? JSON.stringify([runKey]) : runKey;
}
