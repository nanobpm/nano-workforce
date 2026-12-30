// nano-workforce — the batch-dispatch scheduler (issue #1291).
//
// PURE: predicted footprints in, a deterministic wave schedule out. It uses the ONE footprint model of
// the runtime overlap detection (#1293, app/overlapPolicy.ts + `significantFiles`): a file counts as its
// area, or as itself; ignored and edit-anywhere files never conflict. The schedule is expressed as an
// issue-dependency intent, so the existing intent door (app/issueIntentGraph.ts) stays the only compiler.
//
// Order is priority, then size, then age. Every conflict edge points from the earlier issue in that order
// to the later one, so the graph is acyclic by construction and the same input always gives the same plan.
import type { OverlapPolicy } from "./overlapPolicy.ts";
import { significantFiles } from "./prOverlap.ts";

/** Default cap on issues implemented at once in a repository. */
export const DEFAULT_BATCH_PARALLEL = 10;
/** Upper bound of the cap. An issue never needs more direct predecessors than this, which keeps every
 *  generated `after` list within the intent door's MAX_INTENT_PREDECESSORS (a test pins the two). */
export const MAX_BATCH_PARALLEL = 32;

export interface Footprint {
  issue: number;
  files: readonly string[];
  /** Area names the agent predicted; only areas the repository declares count. */
  areas: readonly string[];
  /** 0..1, or null when the agent gave none. */
  confidence: number | null;
}

export interface BatchIssue {
  number: number;
  labels: readonly string[];
  /** null: no usable prediction. The issue is then assumed to conflict with every other one. */
  footprint: Footprint | null;
}

export type BatchEdgeReason = "shared-footprint" | "unknown-footprint" | "parallel-cap";

export interface BatchEdge {
  /** Runs (and merges) first. */
  before: number;
  after: number;
  reason: BatchEdgeReason;
  /** The shared units: file paths and `area:<name>`. Empty for the other reasons. */
  shared: string[];
}

export interface BatchPlan {
  /** Issue numbers per wave, in schedule order. */
  waves: number[][];
  /** Every conflict, plus the edges that enforce the cap. */
  edges: BatchEdge[];
  /** Per issue, the direct predecessors the generated graph needs (transitively reduced). */
  after: Record<string, number[]>;
}

const PRIORITY: Readonly<Record<string, number>> = { critical: 0, urgent: 0, p0: 0, high: 1, p1: 1, medium: 2, normal: 2, p2: 2, low: 3, p3: 3 };
const SIZE: Readonly<Record<string, number>> = { xs: 0, small: 1, s: 1, medium: 2, m: 2, large: 3, l: 3, xl: 4 };
const UNLABELLED = 2;

/** The best (lowest) rank among `<prefix>:<name>` labels (bare names too when `bare`), or null without one. */
function labelRank(labels: readonly string[], prefix: string, ranks: Readonly<Record<string, number>>, bare: RegExp | null): number | null {
  let best: number | null = null;
  for (const raw of labels) {
    const l = raw.trim().toLowerCase();
    const m = new RegExp(`^${prefix}\\s*[:/]\\s*(.+)$`).exec(l);
    const name = m ? m[1] : bare?.test(l) ? l : null;
    if (name === null || !Object.hasOwn(ranks, name)) continue;
    best = best === null ? ranks[name] : Math.min(best, ranks[name]);
  }
  return best;
}

/** The rank a priority label asks for, or null when no label does ("normal" is a label too). */
export const priorityLabelRank = (labels: readonly string[]): number | null => labelRank(labels, "priority", PRIORITY, /^p[0-3]$/);
const priorityRank = (labels: readonly string[]): number => priorityLabelRank(labels) ?? UNLABELLED;
export const sizeRank = (labels: readonly string[]): number => labelRank(labels, "size", SIZE, null) ?? UNLABELLED;

type FootprintPolicy = Pick<OverlapPolicy, "ignore" | "areas" | "editAnywhere">;

/** The conflict units of a footprint, from the same mapping the runtime overlap detection uses. */
export function footprintUnits(f: Footprint, policy: FootprintPolicy): string[] {
  const units = new Set(significantFiles(f.files, policy.ignore, policy));
  for (const a of f.areas) if (Object.hasOwn(policy.areas ?? {}, a)) units.add(`area:${a}`);
  return [...units].sort();
}

/** Schedule order: priority, size label, predicted file count, then age (issue numbers only grow
 *  within a repository, so the lower number is the older issue). */
function byScheduleOrder(a: BatchIssue, b: BatchIssue): number {
  return (
    priorityRank(a.labels) - priorityRank(b.labels) ||
    sizeRank(a.labels) - sizeRank(b.labels) ||
    (a.footprint?.files.length ?? Number.MAX_SAFE_INTEGER) - (b.footprint?.files.length ?? Number.MAX_SAFE_INTEGER) ||
    a.number - b.number
  );
}

/** Schedule one repository's issues. `maxParallel` caps how many are in flight at once. */
export function scheduleBatch(issues: readonly BatchIssue[], policy: FootprintPolicy, maxParallel: number = DEFAULT_BATCH_PARALLEL): BatchPlan {
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > MAX_BATCH_PARALLEL) {
    throw new RangeError(`maxParallel must be an integer from 1 to ${MAX_BATCH_PARALLEL}`);
  }
  const ordered = [...issues].sort(byScheduleOrder);
  const units = new Map(ordered.map((i) => [i.number, i.footprint === null ? null : new Set(footprintUnits(i.footprint, policy))]));
  const edges: BatchEdge[] = [];
  const waves: number[][] = [];
  const waveOf = new Map<number, number>();
  for (const [at, issue] of ordered.entries()) {
    const mine = units.get(issue.number) ?? null;
    let wave = 0;
    for (const earlier of ordered.slice(0, at)) {
      const theirs = units.get(earlier.number) ?? null;
      const unknown = mine === null || theirs === null;
      const shared = unknown ? [] : [...mine].filter((u) => theirs.has(u));
      if (!unknown && shared.length === 0) continue;
      edges.push({ before: earlier.number, after: issue.number, reason: unknown ? "unknown-footprint" : "shared-footprint", shared });
      wave = Math.max(wave, (waveOf.get(earlier.number) ?? 0) + 1);
    }
    while ((waves[wave]?.length ?? 0) >= maxParallel) wave++;
    waves[wave] ??= [];
    waves[wave].push(issue.number);
    waveOf.set(issue.number, wave);
  }
  // Waves alone don't bound a graph run: a fast chain could start its next issue while a whole other
  // wave still runs. When the batch exceeds the cap, give each issue one of `maxParallel` lanes and make
  // it follow the lane's previous issue, so at most `maxParallel` issues are ever in flight.
  if (issues.length > maxParallel) {
    const lanes: number[] = [];
    for (const wave of waves) {
      for (const [lane, issue] of wave.entries()) {
        const previous = lanes[lane];
        if (previous !== undefined && !edges.some((e) => e.before === previous && e.after === issue)) {
          edges.push({ before: previous, after: issue, reason: "parallel-cap", shared: [] });
        }
        lanes[lane] = issue;
      }
    }
  }
  return { waves, edges, after: reducedPredecessors(waves.flat(), edges) };
}

/** Direct predecessors with every one implied by another removed. `order` is topological. */
function reducedPredecessors(order: readonly number[], edges: readonly BatchEdge[]): Record<string, number[]> {
  const ancestors = new Map<number, Set<number>>();
  const out: Record<string, number[]> = {};
  for (const issue of order) {
    const direct = edges.filter((e) => e.after === issue).map((e) => e.before);
    const implied = new Set(direct.flatMap((p) => [...(ancestors.get(p) ?? [])]));
    ancestors.set(issue, new Set([...direct, ...implied]));
    out[String(issue)] = direct.filter((p) => !implied.has(p)).sort((a, b) => a - b);
  }
  return out;
}

/** The plan as an issue-dependency intent for the intent door. */
export function batchIntent(plan: BatchPlan, meta: { name: string; repository: string; baseBranch: string }) {
  return { ...meta, issues: plan.waves.flat().map((issue) => ({ issue, after: plan.after[String(issue)] ?? [] })) };
}
