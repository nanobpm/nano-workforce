// Compact, agent-readable PLAN projection over a validated issue-dependency intent (issue #1580, part of
// epic #1576).
//
// A PURE projection over `previewIssueIntent` (app/issueIntentGraph.ts): it reads the normalized intent
// and the compile result and returns what an authoring agent needs to check its DAG in one call — name,
// counts, roots, leaves, per-issue predecessors, logical depth groups, the deterministic longest
// dependency chain, and the approval-relevant side effects. Depth is LOGICAL (number of merge hops from
// a root), never a runtime estimate. The compiled XML and the expanded delivery graph are omitted unless
// explicitly requested, and every list is bounded so a large intent cannot blow up the agent's context.
//
// On failure it maps each error to the intent input path + issue, keeps the underlying codes (the
// parser/preview `code` and, for a generated-graph rejection, `graphCode`/`graphPath`), and adds an
// actionable correction hint. No I/O, no persistence, no dispatch.
import type { DeliveryGraph, DeliverySideEffect } from "../nano-generated/api-io.d.ts";
import type { NormalizedIssueIntent } from "./issueIntent.ts";
import { type IssueIntentPreview, type IssueIntentPreviewError, previewIssueIntent } from "./issueIntentGraph.ts";

/** Default cap on every per-issue list in the plan (counts always cover the full intent). */
export const DEFAULT_PLAN_LIST_LIMIT = 50;
/** Default cap on the number of diagnostics returned. */
export const DEFAULT_PLAN_ERROR_LIMIT = 20;

export interface IssueIntentPlanOptions {
  /** Max entries per list (issues, roots, leaves, groups, chain, side effects). Default 50. */
  limit?: number;
  /** Max diagnostics returned on failure. Default 20. */
  errorLimit?: number;
  /** Include the compiled semantic BPMN XML (omitted by default). */
  includeBpmn?: boolean;
  /** Include the expanded generated delivery graph (omitted by default). */
  includeGraph?: boolean;
}

/** One issue in the plan: identity, its resolved predecessors (ALL must merge first) and logical depth. */
export interface IssueIntentPlanIssue {
  issue: number;
  ref: string;
  alias: string | null;
  path: string;
  after: Bounded<number>;
  depth: number;
}

/** A bounded list: the (possibly truncated) items plus the full count. */
export interface Bounded<T> {
  items: T[];
  total: number;
  truncated: boolean;
}

export interface IssueIntentPlanSideEffects {
  /** Total side-effecting actions an approval authorises. */
  total: number;
  byKind: { agent: number; connector: number };
  /** Distinct effect descriptions with how many nodes perform each (sorted by description). */
  summary: Bounded<{ kind: string; description: string; count: number }>;
  /** Per-effect detail, mapped back to its issue, ordered by issue number (null last) then node id. */
  effects: Bounded<{ issue: number | null; nodeId: string; kind: string; description: string }>;
}

export interface IssueIntentPlan {
  ok: true;
  name: string;
  repository: string;
  baseBranch: string;
  /** Content digest staging would use for this graph. */
  digest: string;
  counts: {
    issues: number;
    dependencies: number;
    roots: number;
    leaves: number;
    depthGroups: number;
    longestChain: number;
    nodes: number;
    sideEffects: number;
    humanNodes: number;
  };
  roots: Bounded<number>;
  leaves: Bounded<number>;
  issues: Bounded<IssueIntentPlanIssue>;
  /** Issues grouped by logical depth (group i = depth i), each ascending. */
  depthGroups: Bounded<Bounded<number>>;
  /** The longest dependency chain, root first. Ties → smallest issue number at each step. */
  longestChain: Bounded<number>;
  sideEffects: IssueIntentPlanSideEffects;
  /** Only with `includeBpmn`. */
  bpmn?: string;
  /** Only with `includeGraph`. */
  graph?: DeliveryGraph;
}

export interface IssueIntentPlanDiagnostic extends IssueIntentPreviewError {
  /** What to change in the INPUT to fix it. */
  hint: string;
}

export interface IssueIntentPlanFailure {
  ok: false;
  errors: Bounded<IssueIntentPlanDiagnostic>;
}

export type IssueIntentPlanResult = IssueIntentPlan | IssueIntentPlanFailure;

const PARSER_HINTS: Record<string, string> = {
  not_object: "Send a JSON object: { name, repository, baseBranch, issues }.",
  unknown_field: "Remove the field; only name, repository, baseBranch, issues (and issue, id, after per entry) are allowed.",
  invalid_name: "Give a non-empty name of at most 200 characters.",
  invalid_repository: 'Use one repository as "owner/repo".',
  invalid_base_branch: "Use a valid existing branch name, e.g. \"main\".",
  empty_issues: "List at least one issue number in issues.",
  too_many_issues: "Split the intent into smaller graphs within the issue limit.",
  invalid_entry: "Write each entry as an issue number or { issue, id?, after? }.",
  invalid_issue_number: "Use a positive safe integer issue number.",
  invalid_alias: "Use an id starting with a letter: letters, digits, '_' or '-', at most 64 characters.",
  duplicate_issue: "List each issue number once; merge the duplicate entries' after lists.",
  duplicate_alias: "Give each id a unique name.",
  invalid_after: "Write after as an array of issue numbers or ids.",
  too_many_predecessors: "Reduce after to within the predecessor limit, e.g. depend on a later issue that already waits for the others.",
  invalid_ref: "Reference a predecessor by its issue number or its id string.",
  ambiguous_ref: "Reference the predecessor unambiguously by its issue number.",
  unknown_ref: "Add the referenced issue to issues, or remove it from after.",
  duplicate_predecessor: "List each predecessor once in after.",
  self_dependency: "Remove the issue from its own after list.",
  cycle: "Break the cycle: remove one after reference so dependencies flow one way.",
};

const GRAPH_HINTS: Record<string, string> = {
  "too-many-nodes": "The generated graph exceeds the compiler node limit (3 nodes per issue); split the intent into smaller graphs.",
  "too-many-edges": "The generated graph exceeds the compiler edge limit; reduce dependencies or split the intent.",
  "invalid-graph-name": "Shorten the name or remove unsupported characters.",
  "invalid-node-repository": 'Use one repository as "owner/repo".',
  "invalid-node-base-branch": "Use a valid branch name for baseBranch.",
};

function hintFor(e: IssueIntentPreviewError): string {
  if (e.graphCode !== undefined && GRAPH_HINTS[e.graphCode] !== undefined) return GRAPH_HINTS[e.graphCode];
  const parser = PARSER_HINTS[e.code];
  if (parser !== undefined) return parser;
  return e.issue !== undefined
    ? `Fix the entry at ${e.path} (issue ${e.issue}); the generated graph rejected it at ${e.graphPath ?? "an unknown path"}.`
    : "Fix the intent so the generated graph compiles; see the message and graphPath for the rejected element.";
}

function bound<T>(all: readonly T[], limit: number): Bounded<T> {
  return { items: all.slice(0, limit), total: all.length, truncated: all.length > limit };
}

/** The ONE cap normalizer: a non-finite cap (NaN/±Infinity) falls back to the default, then floors at 1,
 * so no caller can silently empty a list (review #1694). */
function normalizeCap(raw: number | undefined, fallback: number): number {
  return raw !== undefined && Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : fallback;
}

const asc = (a: number, b: number): number => a - b;

/** Logical depth per issue (roots 0; else 1 + max predecessor depth) and the best predecessor on the
 * deepest path (ties → smallest issue number). The intent is acyclic (the parser rejects cycles). */
function depths(intent: NormalizedIssueIntent): { depth: Map<number, number>; via: Map<number, number | null> } {
  const after = new Map(intent.issues.map((e) => [e.issue, e.after]));
  const depth = new Map<number, number>();
  const via = new Map<number, number | null>();
  const visit = (n: number): number => {
    const known = depth.get(n);
    if (known !== undefined) return known;
    let best: number | null = null;
    let bestDepth = -1;
    for (const p of [...(after.get(n) ?? [])].sort(asc)) {
      const d = visit(p);
      if (d > bestDepth) {
        bestDepth = d;
        best = p;
      }
    }
    depth.set(n, bestDepth + 1);
    via.set(n, best);
    return bestDepth + 1;
  };
  for (const e of intent.issues) visit(e.issue);
  return { depth, via };
}

/** Project the compact plan from a SUCCESSFUL preview. Pure and deterministic: every list is ordered by
 * issue number, so reordering the input array does not change the projection (except `path`). */
export function projectIssueIntentPlan(preview: IssueIntentPreview, options: IssueIntentPlanOptions = {}): IssueIntentPlan {
  const limit = normalizeCap(options.limit, DEFAULT_PLAN_LIST_LIMIT);
  const { intent, lowered, compiled } = preview;
  const { depth, via } = depths(intent);
  const sorted = [...intent.issues].sort((a, b) => a.issue - b.issue);
  const consumed = new Set(intent.issues.flatMap((e) => e.after));
  const roots = sorted.filter((e) => e.after.length === 0).map((e) => e.issue);
  const leaves = sorted.filter((e) => !consumed.has(e.issue)).map((e) => e.issue);

  const groups: number[][] = [];
  for (const e of sorted) {
    const d = depth.get(e.issue) ?? 0;
    while (groups.length <= d) groups.push([]);
    groups[d].push(e.issue);
  }

  // Longest chain: the deepest issue (ties → smallest number), walked back along `via`.
  let end = sorted[0].issue;
  for (const e of sorted) if ((depth.get(e.issue) ?? 0) > (depth.get(end) ?? 0)) end = e.issue;
  const chain: number[] = [];
  for (let n: number | null = end; n !== null; n = via.get(n) ?? null) chain.unshift(n);

  const effects: DeliverySideEffect[] = compiled.sideEffects;
  const summary = new Map<string, { kind: string; description: string; count: number }>();
  for (const s of effects) {
    const key = `${s.kind}\u0000${s.description}`;
    const prior = summary.get(key);
    if (prior) prior.count += 1;
    else summary.set(key, { kind: s.kind, description: s.description, count: 1 });
  }

  const plan: IssueIntentPlan = {
    ok: true,
    name: intent.name,
    repository: intent.repository,
    baseBranch: intent.baseBranch,
    digest: preview.digest,
    counts: {
      issues: intent.issues.length,
      dependencies: intent.issues.reduce((n, e) => n + e.after.length, 0),
      roots: roots.length,
      leaves: leaves.length,
      depthGroups: groups.length,
      longestChain: chain.length,
      nodes: lowered.graph.nodes.length,
      sideEffects: effects.length,
      humanNodes: compiled.humanNodes.length,
    },
    roots: bound(roots, limit),
    leaves: bound(leaves, limit),
    issues: bound(
      sorted.map((e) => ({ issue: e.issue, ref: e.ref, alias: e.alias, path: e.path, after: bound([...e.after].sort(asc), limit), depth: depth.get(e.issue) ?? 0 })),
      limit,
    ),
    depthGroups: bound(
      groups.map((g) => bound(g, limit)),
      limit,
    ),
    longestChain: bound(chain, limit),
    sideEffects: {
      total: effects.length,
      byKind: {
        agent: effects.filter((s) => s.kind === "agent").length,
        connector: effects.filter((s) => s.kind === "connector").length,
      },
      summary: bound(
        [...summary.values()].sort((a, b) =>
          a.kind === b.kind ? (a.description < b.description ? -1 : a.description > b.description ? 1 : 0) : a.kind < b.kind ? -1 : 1,
        ),
        limit,
      ),
      effects: bound(
        effects
          .map((s) => ({ issue: lowered.sources[s.nodeId]?.issue ?? null, nodeId: s.nodeId, kind: s.kind, description: s.description }))
          .sort((a, b) => {
            if (a.issue !== b.issue) return a.issue === null ? 1 : b.issue === null ? -1 : a.issue - b.issue;
            return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
          }),
        limit,
      ),
    },
  };
  if (options.includeBpmn === true) plan.bpmn = compiled.semanticBpmn;
  if (options.includeGraph === true) plan.graph = lowered.graph;
  return plan;
}

/** Attach correction hints to preview errors, keeping their codes/paths, bounded. */
export function diagnoseIssueIntentErrors(errors: readonly IssueIntentPreviewError[], errorLimit = DEFAULT_PLAN_ERROR_LIMIT): IssueIntentPlanFailure {
  return { ok: false, errors: bound(errors.map((e) => ({ ...e, hint: hintFor(e) })), normalizeCap(errorLimit, DEFAULT_PLAN_ERROR_LIMIT)) };
}

/** Validate, lower, compile and project an intent into the compact plan — or bounded, hinted diagnostics. */
export async function planIssueIntent(input: unknown, options: IssueIntentPlanOptions = {}): Promise<IssueIntentPlanResult> {
  const preview = await previewIssueIntent(input);
  if (!preview.ok) return diagnoseIssueIntentErrors(preview.errors, options.errorLimit);
  return projectIssueIntentPlan(preview, options);
}
