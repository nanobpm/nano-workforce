// Issue-dependency intent → delivery graph LOWERING + pure preview (issue #1579, part of epic #1576).
//
// Sits ABOVE the existing delivery graph → BPMN compiler; it never touches the runtime. It composes
// the two shared helpers:
//   - `parseIssueIntent` (app/issueIntent.ts, #1578) — validation + normalization of the intent;
//   - `buildIssueLifecycle` (app/sequenceIssues.ts, #1577) — the ONE canonical issue-to-merge
//     lifecycle (`agent → connector[converge-merge] → wait[pr, merged]`).
//
// Each issue N lowers to the lifecycle with the stable, collision-free ids `issue-N-open`,
// `issue-N-land`, `issue-N-merged` (issue numbers are unique per intent, and the fixed `issue-` prefix
// plus role suffix can never alias another issue's ids). Every predecessor P feeds the consumer's
// ENTRY from P's MERGED EXIT (never from P's PR-open agent), so `after` means "all referenced PRs have
// merged". Roots have no incoming edge (independent — no global start barrier), leaves have no
// outgoing edge (no global end barrier), and a multi-predecessor entry becomes the compiler's
// parallel AND-join. Disconnected components stay disconnected.
//
// `previewIssueIntent` is PURE: parse → lower → the SAME `compileDeliveryGraphSemantic` +
// `completionPolicyErrors` gate the raw graph doors use. No I/O, no persistence, no dispatch. Any
// graph-level rejection (e.g. the compiler's node/edge ceilings) is surfaced as an error mapped back
// to the intent's input path/issue — the graph is never silently serialized.
import type { DeliveryEdge, DeliveryGraph, DeliveryNode } from "../nano-generated/api-io.d.ts";
import { completionPolicyErrors, validateDeliveryGraph } from "./deliveryGraph.ts";
import { type CompiledDeliveryGraphSemantic, compileDeliveryGraphSemantic } from "./deliveryGraphCompiler.ts";
import { deliveryGraphDigest } from "./deliveryRunner.ts";
import { type IssueIntentError, type NormalizedIssueIntent, parseIssueIntent } from "./issueIntent.ts";
import { buildIssueLifecycle } from "./sequenceIssues.ts";

/** The lifecycle role a generated node plays for its issue. */
export type IssueIntentNodeRole = "open" | "land" | "merged";

/** Source mapping for one generated node: which intent entry produced it. */
export interface IssueIntentNodeSource {
  issue: number;
  /** The intent entry's original input path, e.g. `issues[2]`. */
  path: string;
  role: IssueIntentNodeRole;
}

/** The lowered graph plus its node → source map and per-issue handles. */
export interface LoweredIssueIntent {
  graph: DeliveryGraph;
  /** Generated node id → the intent entry that produced it. */
  sources: Record<string, IssueIntentNodeSource>;
  /** Per issue number: its lifecycle entry (agent) and merged-exit node ids. */
  handles: Record<number, { entry: string; mergedExit: string }>;
}

/** The stable node ids for issue `n`'s lifecycle. */
export function issueIntentNodeIds(n: number): { open: string; land: string; merged: string } {
  return { open: `issue-${n}-open`, land: `issue-${n}-land`, merged: `issue-${n}-merged` };
}

/** Lower an ALREADY-normalized intent to a canonical delivery graph. Pure and deterministic: nodes are
 * emitted in intent input order, predecessor edges in ascending predecessor order. */
export function lowerIssueIntent(intent: NormalizedIssueIntent): LoweredIssueIntent {
  const nodes: DeliveryNode[] = [];
  const edges: DeliveryEdge[] = [];
  const sources: Record<string, IssueIntentNodeSource> = {};
  const handles: Record<number, { entry: string; mergedExit: string }> = {};
  for (const entry of intent.issues) {
    const ids = issueIntentNodeIds(entry.issue);
    const lc = buildIssueLifecycle({
      ids,
      issue: { planKey: entry.ref, repo: intent.repository },
      // Dependency → the predecessor's MERGED exit, never its PR-open entry.
      predecessors: entry.after.map((p) => issueIntentNodeIds(p).merged),
      baseBranch: intent.baseBranch,
    });
    nodes.push(...lc.nodes);
    edges.push(...lc.edges);
    for (const role of ["open", "land", "merged"] as const) {
      sources[ids[role]] = { issue: entry.issue, path: entry.path, role };
    }
    handles[entry.issue] = { entry: lc.entry, mergedExit: lc.mergedExit };
  }
  return { graph: { name: intent.name, nodes, edges }, sources, handles };
}

/** One preview error: the stable code, the INTENT input path, the issue (when known), and — for a
 * graph/compiler rejection — the underlying generated-graph path. */
export interface IssueIntentPreviewError {
  code: string;
  path: string;
  issue?: number;
  message: string;
  /** For a graph-level rejection: the generated-graph path the compiler reported (`nodes[3].agent`). */
  graphPath?: string;
  /** For a graph-level rejection: the underlying stable generated-graph code (`too-many-nodes`, …). */
  graphCode?: string;
}

export interface IssueIntentPreview {
  ok: true;
  intent: NormalizedIssueIntent;
  lowered: LoweredIssueIntent;
  compiled: CompiledDeliveryGraphSemantic;
  /** The content digest staging would use (same `deliveryGraphDigest` as the raw graph doors). */
  digest: string;
}

export type IssueIntentPreviewResult = IssueIntentPreview | { ok: false; errors: IssueIntentPreviewError[] };

function fromParseError(e: IssueIntentError): IssueIntentPreviewError {
  return { code: e.code, path: e.path, ...(e.issue !== undefined ? { issue: e.issue } : {}), message: e.message };
}

/** Map a generated-graph error path back to the intent entry that produced it. */
function mapGraphError(
  graph: DeliveryGraph,
  sources: Record<string, IssueIntentNodeSource>,
  err: { path: string; message: string; code?: string },
  code: string,
): IssueIntentPreviewError {
  const m = /^(nodes|edges)\[(\d+)\]/.exec(err.path);
  let nodeId: string | undefined;
  if (m) {
    const i = Number(m[2]);
    nodeId = m[1] === "nodes" ? graph.nodes[i]?.id : graph.edges?.[i]?.to;
  }
  const src = nodeId !== undefined ? sources[nodeId] : undefined;
  return {
    code,
    path: src ? src.path : "issues",
    ...(src ? { issue: src.issue } : {}),
    message: err.message,
    graphPath: err.path,
    ...(err.code !== undefined ? { graphCode: err.code } : {}),
  };
}

/** Validate, lower and compile an intent WITHOUT any I/O or persistence. Uses the same compiler and
 * authoring gate as the raw graph doors; never returns a graph that would not compile. */
export async function previewIssueIntent(input: unknown): Promise<IssueIntentPreviewResult> {
  const parsed = parseIssueIntent(input);
  if (!parsed.ok) return { ok: false, errors: parsed.errors.map(fromParseError) };
  const lowered = lowerIssueIntent(parsed.intent);
  // Validate first so each rejection keeps its stable graph code (the compiler forwards only
  // `{ path, message }`); the compiler re-runs the same validator, so this adds no second rule set.
  const invalid = validateDeliveryGraph(lowered.graph);
  if (invalid.length > 0) {
    return { ok: false, errors: invalid.map((e) => mapGraphError(lowered.graph, lowered.sources, e, "graph_invalid")) };
  }
  const compiled = await compileDeliveryGraphSemantic(lowered.graph);
  if (!compiled.ok) {
    return { ok: false, errors: compiled.errors.map((e) => mapGraphError(lowered.graph, lowered.sources, e, "graph_invalid")) };
  }
  const policy = completionPolicyErrors(lowered.graph);
  if (policy.length > 0) {
    return { ok: false, errors: policy.map((e) => mapGraphError(lowered.graph, lowered.sources, e, e.code)) };
  }
  return { ok: true, intent: parsed.intent, lowered, compiled, digest: deliveryGraphDigest(compiled.semanticBpmn) };
}
