// nano-workforce — batch dispatch (issue #1291): `nwf start batch`.
//
// `startBatch` resolves a set of issues in ONE repository and starts the `batch-plan` process. Its
// footprint agent predicts the files and areas each issue will touch; `recordBatchPlan` then schedules
// the issues (app/batchSchedule.ts, pure), lowers the schedule to an issue-dependency intent and stages it
// through the one compile-and-stage flow every other door uses. Nothing here dispatches: the staged graph
// waits for the operator's one confirmation in the cockpit. `pollFootprintActuals` later compares each
// prediction with the files the merged PR changed; `footprintHitRate` reports the result in `nwf status`.
import { randomUUID } from "node:crypto";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { AGENT_SLA_TIMEOUT } from "./agentSla.ts";
import { type BatchIssue, type BatchPlan, batchIntent, DEFAULT_BATCH_PARALLEL, type Footprint, footprintUnits, MAX_BATCH_PARALLEL, scheduleBatch } from "./batchSchedule.ts";
import { compileAndStageDeliveryGraph } from "./deliveryGraphStage.ts";
import { fetchDefaultBranch, fetchPrFiles, GITHUB_REST_TIMEOUT_MS, githubRest, isRepoSlug } from "./github.ts";
import { throwOnGraphqlErrors } from "./githubTransient.ts";
import { derivedTrackingTable } from "./instanceTracking.ts";
import { MAX_INTENT_ISSUES, MAX_INTENT_NAME_LENGTH } from "./issueIntent.ts";
import { previewIssueIntent } from "./issueIntentGraph.ts";
import { parseIssue } from "./issueParse.ts";
import { loadMergeProtocolChecked } from "./mergeProtocol.ts";
import { DEFAULT_OVERLAP_POLICY, type OverlapPolicy } from "./overlapPolicy.ts";
import { repoEnvelopeVars } from "./repoEnvelope.ts";

export const BATCH_PROCESS_ID = "batch-plan";
/** Bounds on one agent footprint, so a runaway answer can't bloat the row. */
const MAX_FOOTPRINT_ENTRIES = 500;
/** How long a prediction waits for its merged PR before the comparison gives up. */
const COMPARE_WINDOW_MS = 60 * 24 * 60 * 60_000;
/** The least time between two looks at one issue, and the most issues looked at per poll pass. */
const COMPARE_EVERY_MS = 30 * 60_000;
const COMPARE_PER_PASS = 5;

export type BatchPolicy = Pick<OverlapPolicy, "ignore" | "areas" | "editAnywhere">;

export type BatchIssueInfo = {
  number: number;
  title: string;
  labels: string[];
};

export interface BatchRunRow {
  run_id: string;
  repo: string;
  name: string;
  base_branch: string;
  max_parallel: number;
  plan_only: number;
  status: string;
  issues: string;
  policy: string;
  origin: string;
  process_key: string | null;
  footprints: string | null;
  plan: string | null;
  digest: string | null;
  review_url: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

type BatchTrackedRow = BatchRunRow & { derived_status: string };

interface FootprintRow {
  issue_key: string;
  repo: string;
  issue_number: number;
  footprint: string;
  policy: string;
  predicted_at: string;
  predicted_units: number | null;
  actual_units: number | null;
  hit_units: number | null;
  compared_at: string | null;
}

const batchRuns = (data: DataLayer) => data.table<BatchRunRow>("batch_runs", "run_id");
/** Reads that show a status go through the tracking view, so a cancelled run never looks live. */
const batchTracking = (data: DataLayer) => derivedTrackingTable<BatchTrackedRow>(data, "batch_runs", "run_id");

/** A request the caller must fix (HTTP 400). */
export class BatchInputError extends Error {}
/** GitHub could not be read, so nothing was started (HTTP 503). */
export class BatchUnavailableError extends Error {}

/** The GitHub reads batch dispatch needs; tests replace them through {@link setBatchGithubFactory}. */
export interface BatchGithub {
  /** An issue by number, or null when the number is a pull request. */
  issue(repo: string, number: number): Promise<(BatchIssueInfo & { open: boolean }) | null>;
  /** Open issues with this label and/or milestone (number or title), at most `limit`. */
  select(repo: string, by: { label?: string; milestone?: string }, limit: number): Promise<BatchIssueInfo[]>;
  defaultBranch(repo: string): Promise<string | null>;
  /** The repo's overlap policy, or null when it could not be read. */
  policy(repo: string): Promise<BatchPolicy | null>;
  /** The merged PR in this repository that closed the issue, or null. */
  mergedPr(repo: string, number: number): Promise<number | null>;
  prFiles(repo: string, number: number): Promise<string[] | null>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
/** The value at a path of object keys, or undefined. */
function dig(v: unknown, ...path: string[]): unknown {
  return path.reduce<unknown>((at, key) => (isRecord(at) ? at[key] : undefined), v);
}

/** One REST issue payload, or null for a pull request (the issues API returns both). */
function issueInfo(raw: unknown): (BatchIssueInfo & { open: boolean }) | null {
  if (!isRecord(raw) || typeof raw.number !== "number" || raw.pull_request !== undefined) return null;
  const labels = Array.isArray(raw.labels) ? raw.labels.map((l) => (typeof l === "string" ? l : dig(l, "name"))) : [];
  return {
    number: raw.number,
    title: typeof raw.title === "string" ? raw.title : "",
    labels: labels.filter((l): l is string => typeof l === "string" && l !== ""),
    open: raw.state === "open",
  };
}

const CLOSING_PRS = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){closedByPullRequestsReferences(first:20,includeClosedPrs:true){nodes{number state repository{nameWithOwner}}}}}}`;

/** The production {@link BatchGithub}, over the shared GitHub transport. */
export function batchGithub(token: string): BatchGithub {
  const call = githubRest("batch.batch-github", token);
  const rest = async (method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> => {
    const res = await call(method, path, body);
    if (res === null) throw new Error("no GitHub transport: gh is unavailable and GITHUB_TOKEN is unset");
    return res;
  };
  const pages = async (path: string, visit: (item: unknown) => boolean): Promise<void> => {
    for (let page = 1; ; page++) {
      const res = await rest("GET", `${path}&per_page=100&page=${page}`);
      if (!Array.isArray(res)) throw new Error("unreadable GitHub response");
      for (const item of res) if (!visit(item)) return;
      if (res.length < 100) return;
    }
  };
  return {
    issue: async (repo, number) => issueInfo(await rest("GET", `repos/${repo}/issues/${number}`)),
    async select(repo, by, limit) {
      let query = `repos/${repo}/issues?state=open`;
      if (by.label !== undefined) query += `&labels=${encodeURIComponent(by.label)}`;
      if (by.milestone !== undefined) {
        const wanted = by.milestone;
        let found: number | null = null;
        await pages(`repos/${repo}/milestones?state=all`, (m) => {
          const number = dig(m, "number");
          if (typeof number === "number" && (dig(m, "title") === wanted || String(number) === wanted)) found = number;
          return found === null;
        });
        if (found === null) throw new BatchInputError(`no milestone "${wanted}" in ${repo}`);
        query += `&milestone=${found}`;
      }
      const out: BatchIssueInfo[] = [];
      await pages(query, (raw) => {
        const info = issueInfo(raw);
        if (info) out.push({ number: info.number, title: info.title, labels: info.labels });
        return out.length < limit;
      });
      return out;
    },
    defaultBranch: (repo) => fetchDefaultBranch(repo, token, { timeoutMs: GITHUB_REST_TIMEOUT_MS }),
    async policy(repo) {
      const protocol = await loadMergeProtocolChecked(repo, token);
      if (protocol === null) return null;
      const { ignore, areas, editAnywhere } = protocol.overlap ?? DEFAULT_OVERLAP_POLICY;
      return { ignore, ...(areas ? { areas } : {}), ...(editAnywhere ? { editAnywhere } : {}) };
    },
    async mergedPr(repo, number) {
      const [owner, name] = repo.split("/");
      const res = await rest("POST", "graphql", { query: CLOSING_PRS, variables: { owner, name, number } });
      throwOnGraphqlErrors(res);
      const nodes = dig(res, "data", "repository", "issue", "closedByPullRequestsReferences", "nodes");
      for (const pr of Array.isArray(nodes) ? nodes : []) {
        const n = dig(pr, "number");
        const at = dig(pr, "repository", "nameWithOwner");
        if (dig(pr, "state") === "MERGED" && typeof n === "number" && typeof at === "string" && at.toLowerCase() === repo.toLowerCase()) return n;
      }
      return null;
    },
    prFiles: (repo, number) => fetchPrFiles(repo, number, token, GITHUB_REST_TIMEOUT_MS),
  };
}

let githubFactory: (token: string) => BatchGithub = batchGithub;
/** Test seam: replace the GitHub transport. Returns a restore function. */
export function setBatchGithubFactory(f: (token: string) => BatchGithub): () => void {
  const prev = githubFactory;
  githubFactory = f;
  return () => {
    githubFactory = prev;
  };
}
export const currentBatchGithub = (token: string = process.env.GITHUB_TOKEN ?? ""): BatchGithub => githubFactory(token);

// ── Start ────────────────────────────────────────────────────────────────────────────────────────

export interface BatchRequest {
  /** `owner/repo#N` references separated by spaces or commas (one string, so the CLI can bind it). */
  issues?: string;
  /** The repository for `label` / `milestone`; optional when `issues` names it. */
  repo?: string;
  label?: string;
  milestone?: string;
  name?: string;
  baseBranch?: string;
  maxParallel?: number;
  /** Show the waves without staging. Not named `dryRun`: the CLI's own `--dry-run` never sends the request. */
  planOnly?: boolean;
}

export interface StartedBatch {
  runId: string;
  repo: string;
  issues: number[];
  planOnly: boolean;
  status: string;
  processInstanceKey: string;
}

const text = (v: string | undefined): string | undefined => (v?.trim() ? v.trim() : undefined);

/** Resolve the request to one repository and a non-empty set of open issues. */
async function resolveBatch(github: BatchGithub, req: BatchRequest): Promise<{ repo: string; issues: BatchIssueInfo[] }> {
  const refs = (req.issues ?? "").split(/[\s,]+/).filter((r) => r !== "");
  const parsed = refs.map((r) => {
    const p = parseIssue(r);
    if (!p) throw new BatchInputError(`could not parse issue "${r}" (use owner/repo#123 or an issue URL)`);
    return p;
  });
  const repo = text(req.repo) ?? parsed[0]?.repo;
  const label = text(req.label);
  const milestone = text(req.milestone);
  if (parsed.length === 0 && label === undefined && milestone === undefined) throw new BatchInputError("give issues, a label or a milestone");
  if (repo === undefined || !isRepoSlug(repo)) throw new BatchInputError("repo is required (owner/repo) when no issue names it");
  const other = parsed.find((p) => p.repo.toLowerCase() !== repo.toLowerCase());
  if (other) throw new BatchInputError(`a batch covers one repository: ${other.planKey} is not in ${repo}`);
  const numbers = [...new Set(parsed.map((p) => p.number))];
  const tooMany = () => new BatchInputError(`a batch has at most ${MAX_INTENT_ISSUES} issues`);
  if (numbers.length > MAX_INTENT_ISSUES) throw tooMany();

  const found = new Map<number, BatchIssueInfo>();
  for (const n of numbers) {
    const issue = await github.issue(repo, n);
    if (!issue) throw new BatchInputError(`${repo}#${n} is a pull request, not an issue`);
    if (!issue.open) throw new BatchInputError(`${repo}#${n} is closed`);
    found.set(n, { number: n, title: issue.title, labels: issue.labels });
  }
  if (label !== undefined || milestone !== undefined) {
    const by = { ...(label === undefined ? {} : { label }), ...(milestone === undefined ? {} : { milestone }) };
    for (const i of await github.select(repo, by, MAX_INTENT_ISSUES + 1)) found.set(i.number, i);
  }
  if (found.size === 0) throw new BatchInputError("no open issue matches the selectors");
  if (found.size > MAX_INTENT_ISSUES) throw tooMany();
  return { repo, issues: [...found.values()].sort((a, b) => a.number - b.number) };
}

/** What the footprint agent is told about this batch (appended to prompts/footprint.md). */
export function footprintBrief(repo: string, baseBranch: string, issues: readonly BatchIssueInfo[], policy: BatchPolicy): string {
  const areas = Object.entries(policy.areas ?? {}).map(([name, globs]) => `- \`${name}\`: ${globs.map((g) => `\`${g}\``).join(", ")}`);
  return [
    `Repository: ${repo} (base branch \`${baseBranch}\`)`,
    `Issues to predict:\n${issues.map((i) => `- ${repo}#${i.number}`).join("\n")}`,
    areas.length > 0 ? `Declared areas (use these names only):\n${areas.join("\n")}` : "This repository declares no areas: return an empty `areas` list.",
  ].join("\n\n");
}

export interface StartBatchDeps {
  data: DataLayer;
  engine: Pick<EngineClient, "createInstance">;
  github: BatchGithub;
  /** The public origin of the request, for the review URL. */
  origin: string;
  now?: () => Date;
  /** ISO duration bounding the footprint agent; tests shorten it. */
  agentSlaTimeout?: string;
}

/** Resolve the issues, record the run and start its planning process. */
export async function startBatch(deps: StartBatchDeps, req: BatchRequest): Promise<StartedBatch> {
  const maxParallel = req.maxParallel ?? DEFAULT_BATCH_PARALLEL;
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > MAX_BATCH_PARALLEL) {
    throw new BatchInputError(`maxParallel must be an integer from 1 to ${MAX_BATCH_PARALLEL}`);
  }
  let repo: string;
  let issues: BatchIssueInfo[];
  let baseBranch: string | null | undefined;
  let policy: BatchPolicy | null;
  try {
    ({ repo, issues } = await resolveBatch(deps.github, req));
    baseBranch = text(req.baseBranch) ?? (await deps.github.defaultBranch(repo));
    policy = await deps.github.policy(repo);
  } catch (err) {
    if (err instanceof BatchInputError) throw err;
    throw new BatchUnavailableError(`could not read GitHub: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!baseBranch) throw new BatchUnavailableError(`could not read the default branch of ${repo}; pass baseBranch`);
  if (policy === null) throw new BatchUnavailableError(`could not read the merge protocol of ${repo}`);
  const name = text(req.name) ?? `batch ${repo} ${issues.map((i) => `#${i.number}`).join(" ")}`.slice(0, MAX_INTENT_NAME_LENGTH);
  // Check everything the caller supplied (name, base branch) now, not after the agent has run.
  const probe = await previewIssueIntent({ name, repository: repo, baseBranch, issues: issues.map((i) => i.number) });
  if (!probe.ok) throw new BatchInputError(probe.errors.map((e) => e.message).join("; "));

  const at = (deps.now ?? (() => new Date()))().toISOString();
  const runId = randomUUID();
  const planOnly = req.planOnly === true;
  await batchRuns(deps.data).insert({
    run_id: runId,
    repo,
    name,
    base_branch: baseBranch,
    max_parallel: maxParallel,
    plan_only: planOnly ? 1 : 0,
    status: "planning",
    issues: JSON.stringify(issues),
    policy: JSON.stringify(policy),
    origin: deps.origin,
    process_key: null,
    footprints: null,
    plan: null,
    digest: null,
    review_url: null,
    error: null,
    created_at: at,
    updated_at: at,
  });
  try {
    const { processInstanceKey } = await deps.engine.createInstance({
      processDefinitionId: BATCH_PROCESS_ID,
      variables: {
        batchRunId: runId,
        repo,
        agentSlaTimeout: deps.agentSlaTimeout ?? AGENT_SLA_TIMEOUT,
        footprintBrief: footprintBrief(repo, baseBranch, issues, policy),
        ...repoEnvelopeVars(repo, baseBranch),
      },
    });
    await batchRuns(deps.data).update(runId, { process_key: String(processInstanceKey) });
    return { runId, repo, issues: issues.map((i) => i.number), planOnly, status: "planning", processInstanceKey: String(processInstanceKey) };
  } catch (err) {
    await failBatch(deps.data, runId, `could not start the planning process: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

// ── Plan ─────────────────────────────────────────────────────────────────────────────────────────

export async function failBatch(data: DataLayer, runId: string, error: string): Promise<void> {
  await batchRuns(data).update(runId, { status: "failed", error, updated_at: new Date().toISOString() });
}

function strings(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const cleaned = v.filter((s): s is string => typeof s === "string").map((s) => s.trim().replace(/^\.?\//, ""));
  return [...new Set(cleaned.filter((s) => s !== ""))].slice(0, MAX_FOOTPRINT_ENTRIES);
}

/** The usable predictions in an agent's answer. An entry that names neither a file nor a declared area
 *  says nothing about conflicts, so it is dropped and its issue is scheduled as "unknown". */
export function parseFootprints(raw: unknown, issues: readonly number[], policy: BatchPolicy): Footprint[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const out = new Map<number, Footprint>();
  for (const e of Array.isArray(value) ? value : []) {
    if (!isRecord(e)) continue;
    const ref = typeof e.issue === "string" ? /(?:^|#)(\d+)$/.exec(e.issue.trim())?.[1] : e.issue;
    const issue = Number(ref);
    if (!issues.includes(issue) || out.has(issue)) continue;
    const files = strings(e.files);
    const areas = strings(e.areas).filter((a) => Object.hasOwn(policy.areas ?? {}, a));
    if (files.length === 0 && areas.length === 0) continue;
    const c = e.confidence;
    out.set(issue, { issue, files, areas, confidence: typeof c === "number" && c >= 0 && c <= 1 ? c : null });
  }
  return [...out.values()].sort((a, b) => a.issue - b.issue);
}

/** Turn the agent's predictions into a schedule and, unless the run is plan-only, stage it. Safe to repeat:
 *  the same answer produces the same digest. Returns the run's new status. */
export async function recordBatchPlan(data: DataLayer, runId: string, rawFootprints: unknown, now: Date = new Date()): Promise<string> {
  const row = await batchRuns(data).get(runId);
  if (!row) throw new Error(`no batch run ${runId}`);
  const issues: BatchIssueInfo[] = JSON.parse(row.issues);
  const policy: BatchPolicy = JSON.parse(row.policy);
  const footprints = parseFootprints(rawFootprints, issues.map((i) => i.number), policy);
  if (footprints.length === 0) {
    await failBatch(data, runId, "the footprint agent returned no usable prediction");
    return "failed";
  }
  const byIssue = new Map(footprints.map((f) => [f.issue, f]));
  const plan = scheduleBatch(
    issues.map((i): BatchIssue => ({ number: i.number, labels: i.labels, footprint: byIssue.get(i.number) ?? null })),
    policy,
    row.max_parallel,
  );
  const at = now.toISOString();
  const planned = { footprints: JSON.stringify(footprints), plan: JSON.stringify(plan), updated_at: at };
  if (row.plan_only === 1) {
    await batchRuns(data).update(runId, { ...planned, status: "planned" });
    return "planned";
  }
  const preview = await previewIssueIntent(batchIntent(plan, { name: row.name, repository: row.repo, baseBranch: row.base_branch }));
  if (!preview.ok) {
    await batchRuns(data).update(runId, { ...planned, status: "failed", error: preview.errors.map((e) => e.message).join("; ") });
    return "failed";
  }
  const graph = preview.lowered.graph;
  const staged = await compileAndStageDeliveryGraph(data, graph, JSON.stringify(graph), row.origin);
  if (!staged.ok) {
    await batchRuns(data).update(runId, { ...planned, status: "failed", error: staged.body.errors.map((e) => e.message).join("; ") });
    return "failed";
  }
  for (const f of footprints) {
    await data.open().exec(
      `INSERT INTO issue_footprints (issue_key, repo, issue_number, run_id, footprint, policy, predicted_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(issue_key) DO UPDATE SET run_id = excluded.run_id, footprint = excluded.footprint, policy = excluded.policy,
           predicted_at = excluded.predicted_at, checked_at = NULL, pr_key = NULL, predicted_units = NULL, actual_units = NULL,
           hit_units = NULL, compared_at = NULL
         WHERE issue_footprints.run_id <> excluded.run_id`,
      [`${row.repo}#${f.issue}`, row.repo, f.issue, runId, JSON.stringify(f), row.policy, at],
    );
  }
  await batchRuns(data).update(runId, { ...planned, status: "staged", digest: staged.digest, review_url: staged.body.reviewUrl });
  return "staged";
}

// ── Read ─────────────────────────────────────────────────────────────────────────────────────────

function batchSummary(r: BatchTrackedRow) {
  return {
    runId: r.run_id,
    repo: r.repo,
    name: r.name,
    status: r.derived_status,
    planOnly: r.plan_only === 1,
    maxParallel: r.max_parallel,
    processInstanceKey: r.process_key,
    digest: r.digest,
    reviewUrl: r.review_url,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** One run with its waves, edges and predictions, or null. */
export async function readBatch(data: DataLayer, runId: string) {
  const row = await batchTracking(data).get(runId);
  if (!row) return null;
  const plan: BatchPlan | null = row.plan === null ? null : JSON.parse(row.plan);
  const issues: BatchIssueInfo[] = JSON.parse(row.issues);
  const footprints: Footprint[] = row.footprints === null ? [] : JSON.parse(row.footprints);
  return {
    ...batchSummary(row),
    issues,
    waves: plan?.waves ?? [],
    edges: (plan?.edges ?? []).map((e) => ({ ...e, why: edgeText(e) })),
    footprints: footprints.map((f) => ({ ...f, files: [...f.files], areas: [...f.areas] })),
  };
}

/** Why an edge exists, in one line. */
export function edgeText(e: BatchPlan["edges"][number]): string {
  if (e.reason === "shared-footprint") return `#${e.after} waits for #${e.before}: both touch ${e.shared.join(", ")}`;
  if (e.reason === "unknown-footprint") return `#${e.after} waits for #${e.before}: a footprint is unknown, so a conflict is assumed`;
  return `#${e.after} waits for #${e.before}: parallelism cap`;
}

/** The latest runs, newest first. */
export async function listBatches(data: DataLayer) {
  const rows = await batchTracking(data).all();
  return rows
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 50)
    .map(batchSummary);
}

// ── Feedback: prediction versus actual ───────────────────────────────────────────────────────────

/** Compare pending predictions with the files their merged PRs changed. Idempotent and bounded: each
 *  issue is looked at every {@link COMPARE_EVERY_MS} until its PR merges or the window closes. */
export async function pollFootprintActuals(data: DataLayer, github: BatchGithub, now: Date = new Date()): Promise<number> {
  const at = now.toISOString();
  const db = data.open();
  const pending = await db.query<FootprintRow>(
    `SELECT * FROM issue_footprints
      WHERE compared_at IS NULL AND predicted_at > ? AND (checked_at IS NULL OR checked_at < ?)
      ORDER BY checked_at IS NOT NULL, checked_at, issue_key LIMIT ?`,
    [new Date(now.getTime() - COMPARE_WINDOW_MS).toISOString(), new Date(now.getTime() - COMPARE_EVERY_MS).toISOString(), COMPARE_PER_PASS],
  );
  let compared = 0;
  for (const row of pending) {
    // Stamp first: an issue whose read fails waits its turn instead of blocking the others.
    await db.exec("UPDATE issue_footprints SET checked_at = ? WHERE issue_key = ?", [at, row.issue_key]);
    try {
      const pr = await github.mergedPr(row.repo, row.issue_number);
      const files = pr === null ? null : await github.prFiles(row.repo, pr);
      if (pr === null || files === null) continue;
      const footprint: Footprint = JSON.parse(row.footprint);
      const policy: BatchPolicy = JSON.parse(row.policy);
      const predicted = footprintUnits(footprint, policy);
      const actual = new Set(footprintUnits({ ...footprint, files, areas: [] }, policy));
      await db.exec(
        // Fenced on `predicted_at`: a re-plan during the read owns the row now.
        `UPDATE issue_footprints SET pr_key = ?, predicted_units = ?, actual_units = ?, hit_units = ?, compared_at = ?
          WHERE issue_key = ? AND predicted_at = ?`,
        [`${row.repo}#${pr}`, predicted.length, actual.size, predicted.filter((u) => actual.has(u)).length, at, row.issue_key, row.predicted_at],
      );
      compared += 1;
    } catch (err) {
      console.error(`[poller] footprint ${row.issue_key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return compared;
}

export interface FootprintHitRate {
  /** Issues whose prediction has been compared with a merged PR. */
  compared: number;
  /** Share of the changed files/areas that were predicted (0..1); null before the first comparison. */
  hitRate: number | null;
  /** Share of the predicted files/areas that were changed (0..1); low means over-prediction. */
  precision: number | null;
}

/** The hit rate `nwf status` reports. */
export async function footprintHitRate(data: DataLayer): Promise<FootprintHitRate> {
  const rows = (await data.table<FootprintRow>("issue_footprints", "issue_key").all()).filter((r) => r.compared_at);
  const sum = (of: (r: FootprintRow) => number | null) => rows.reduce((n, r) => n + (of(r) ?? 0), 0);
  const hits = sum((r) => r.hit_units);
  const share = (of: number) => (of === 0 ? null : Math.round((hits / of) * 1000) / 1000);
  return { compared: rows.length, hitRate: share(sum((r) => r.actual_units)), precision: share(sum((r) => r.predicted_units)) };
}
