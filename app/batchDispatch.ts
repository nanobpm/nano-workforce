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
import { proposalReviewUrl } from "./deliveryGraphProposals.ts";
import { compileAndStageDeliveryGraph } from "./deliveryGraphStage.ts";
import { findTaggedInstances } from "./engineCreate.ts";
import { fetchDefaultBranch, fetchPrFiles, GITHUB_REST_TIMEOUT_MS, githubRest, isRepoSlug } from "./github.ts";
import { throwOnGraphqlErrors } from "./githubTransient.ts";
import { derivedTrackingTable, trackingTargetFor } from "./instanceTracking.ts";
import { MAX_INTENT_ISSUES, MAX_INTENT_NAME_LENGTH } from "./issueIntent.ts";
import { previewIssueIntent } from "./issueIntentGraph.ts";
import { parseIssue } from "./issueParse.ts";
import { loadMergeProtocolChecked } from "./mergeProtocol.ts";
import { DEFAULT_OVERLAP_POLICY, type OverlapPolicy } from "./overlapPolicy.ts";
import { DEFAULT_PRIORITY, parsePriority, priorityFromLabels, type RunPriority, recordRunPriority, withRunStart } from "./priority.ts";
import { repoEnvelopeVars } from "./repoEnvelope.ts";
import { serialSection } from "./serialTx.ts";

export const BATCH_PROCESS_ID = "batch-plan";
/** The most files (or areas) one prediction may list. A longer one is unusable, never cut: the entry
 *  that was dropped could be the only conflict. */
const MAX_FOOTPRINT_ENTRIES = 500;
/** How long a prediction waits for its merged PR before the comparison gives up. */
const COMPARE_WINDOW_MS = 60 * 24 * 60 * 60_000;
/** The least time between two looks at one issue, and the most issues looked at per poll pass. */
const COMPARE_EVERY_MS = 30 * 60_000;
const COMPARE_PER_PASS = 5;
/** How old a run without a process key must be before {@link recoverUnlinkedBatches} looks at it: longer
 *  than a start request can be in flight plus the lag of the engine's search. */
const UNLINKED_AFTER_MS = 10 * 60_000;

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
/** Every read of a run's status goes through the tracking view: a cancelled run keeps `planning` on the
 *  base row, and only the view derives `abandoned`. */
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
  /** The PR in this repository that closes the issue and merged last, counting only merges after `since`
   *  (ISO time); null when there is none. */
  mergedPr(repo: string, number: number, since: string): Promise<number | null>;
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

const CLOSING_PRS = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){closedByPullRequestsReferences(first:100,includeClosedPrs:true){nodes{number state mergedAt repository{nameWithOwner}}}}}}`;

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
    async mergedPr(repo, number, since) {
      const [owner, name] = repo.split("/");
      const res = await rest("POST", "graphql", { query: CLOSING_PRS, variables: { owner, name, number } });
      throwOnGraphqlErrors(res);
      const nodes = dig(res, "data", "repository", "issue", "closedByPullRequestsReferences", "nodes");
      // A reopened issue still lists the PRs that closed it before; those say nothing about this prediction.
      let latest: { number: number; at: number } | null = null;
      for (const pr of Array.isArray(nodes) ? nodes : []) {
        const n = dig(pr, "number");
        const mergedAt = Date.parse(String(dig(pr, "mergedAt")));
        const at = dig(pr, "repository", "nameWithOwner");
        if (dig(pr, "state") !== "MERGED" || typeof n !== "number" || typeof at !== "string" || at.toLowerCase() !== repo.toLowerCase()) continue;
        if (mergedAt > (latest?.at ?? Date.parse(since))) latest = { number: n, at: mergedAt };
      }
      return latest?.number ?? null;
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
  /** `owner/repo#N` references or issue URLs. One entry may name several, separated by spaces or commas. */
  issues?: string[];
  /** The repository for `label` / `milestone`; optional when `issues` names it. */
  repo?: string;
  label?: string;
  milestone?: string;
  name?: string;
  baseBranch?: string;
  maxParallel?: number;
  /** Issue #2053: for the whole batch. Absent = the most urgent priority label among its issues. */
  priority?: number;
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
  const refs = (req.issues ?? []).flatMap((entry) => entry.split(/[\s,]+/)).filter((r) => r !== "");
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
  const given = parsePriority(req.priority);
  if (!given.ok) throw new BatchInputError(given.error);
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
  // One graph is one run, so its issues share a priority: the most urgent of them.
  const labelled = issues.map((i) => priorityFromLabels(i.labels));
  const urgent = Math.max(...labelled.map((p) => p ?? DEFAULT_PRIORITY));
  const priority: RunPriority = given.priority !== undefined ? { priority: given.priority, source: "explicit" } : { priority: urgent, source: labelled.every((p) => p === null) ? "default" : "label" };
  return await withRunStart([runId], async () => {
  await recordRunPriority(deps.data, runId, priority);
  await serialSection(() => batchRuns(deps.data).insert({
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
  }));
  try {
    const { processInstanceKey } = await deps.engine.createInstance({
      processDefinitionId: BATCH_PROCESS_ID,
      variables: {
        batchRunId: runId,
        repo,
        priority: priority.priority,
        agentSlaTimeout: deps.agentSlaTimeout ?? AGENT_SLA_TIMEOUT,
        footprintBrief: footprintBrief(repo, baseBranch, issues, policy),
        ...repoEnvelopeVars(repo, baseBranch),
      },
    });
    await serialSection(() => batchRuns(deps.data).update(runId, { process_key: String(processInstanceKey) }));
    return { runId, repo, issues: issues.map((i) => i.number), planOnly, status: "planning", processInstanceKey: String(processInstanceKey) };
  } catch (err) {
    await failBatch(deps.data, runId, `could not start the planning process: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
  });
}

/** Issue #2053: record that run `runKey` launches this staged revision, and return the batch that staged it.
 *  Null for any other graph; the run then no longer counts as an earlier batch's. */
export function linkBatchGraph(data: DataLayer, digest: string, stageSeq: number | null, runKey: string): Promise<string | null> {
  return serialSection(async () => {
    const db = data.open();
    await db.exec("UPDATE batch_graphs SET run_key = NULL WHERE run_key = ?", [runKey]);
    if (stageSeq === null) return null;
    await db.exec("UPDATE batch_graphs SET run_key = ? WHERE digest = ? AND stage_seq = ?", [runKey, digest, stageSeq]);
    const [row] = await db.query<{ batch_run_id: string }>("SELECT batch_run_id FROM batch_graphs WHERE digest = ? AND stage_seq = ?", [digest, stageSeq]);
    return row?.batch_run_id ?? null;
  });
}

/** Settle runs whose start was interrupted between the `batch_runs` insert and the `process_key` write
 *  (issue #2036): instance tracking can't see a run without a key, so it would stay `planning` forever. A run
 *  whose process exists gets its key and carries on; one without a process fails. When the engine can't
 *  answer, the run waits for the next pass. Returns how many runs it linked or failed. */
export async function recoverUnlinkedBatches(data: DataLayer, engine: Parameters<typeof findTaggedInstances>[0], now: Date = new Date()): Promise<number> {
  const db = data.open();
  const unlinked = await serialSection(() => db.query<Pick<BatchRunRow, "run_id" | "created_at">>(
    "SELECT run_id, created_at FROM batch_runs WHERE status = 'planning' AND process_key IS NULL AND created_at < ? ORDER BY created_at",
    [new Date(now.getTime() - UNLINKED_AFTER_MS).toISOString()],
  ));
  let recovered = 0;
  for (const { run_id: runId, created_at: createdAt } of unlinked) {
    try {
      // Bounded on both sides: batches started later must not push the walk over its page limit.
      const startedAfterMs = Date.parse(createdAt);
      const scope = { processDefinitionId: BATCH_PROCESS_ID, startedAfterMs, startedBeforeMs: startedAfterMs + UNLINKED_AFTER_MS };
      const found = await findTaggedInstances(engine, scope, "batchRunId", runId);
      if (found === undefined) continue; // cannot tell: never read as "no process"
      const key = found[0];
      const changed = await serialSection(async () => {
        // Re-read under the queue: the start may have written its key during the search.
        if ((await trackedRun(data, runId)).process_key !== null) return false;
        if (key === undefined) return settleBatch(db, runId, { status: "failed", error: "the planning process was never started" }, now.toISOString());
        return (await db.exec("UPDATE batch_runs SET process_key = ? WHERE run_id = ?", [key, runId])).changed > 0;
      });
      if (changed) recovered++;
    } catch (err) {
      console.error(`[poller] batch run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return recovered;
}

// ── Plan ─────────────────────────────────────────────────────────────────────────────────────────

type BatchOutcome = Pick<BatchRunRow, "status"> & Partial<Pick<BatchRunRow, "footprints" | "plan" | "digest" | "review_url" | "error">>;

/** The one write that ends planning. Only a run whose DERIVED status is `planning` can be settled, so a
 *  redelivered or late job never changes the outcome and a cancelled run never gets one. Returns whether
 *  this call settled it. Call it with the shared queue held. */
async function settleBatch(db: ReturnType<DataLayer["open"]>, runId: string, o: BatchOutcome, at: string): Promise<boolean> {
  const { view, statusColumn } = trackingTargetFor("batch_runs");
  const { changed } = await db.exec(
    `UPDATE batch_runs SET status = ?, footprints = ?, plan = ?, digest = ?, review_url = ?, error = ?, updated_at = ?
      WHERE run_id = ? AND EXISTS (SELECT 1 FROM "${view}" v WHERE v.run_id = ? AND v."${statusColumn}" = 'planning')`,
    [o.status, o.footprints ?? null, o.plan ?? null, o.digest ?? null, o.review_url ?? null, o.error ?? null, at, runId, runId],
  );
  return changed > 0;
}

/** Settle the run unless it already is, and return the status that is on record. */
async function settleOrReplay(data: DataLayer, runId: string, outcome: BatchOutcome, at: string): Promise<string> {
  return serialSection(async () => {
    if (await settleBatch(data.open(), runId, outcome, at)) return outcome.status;
    return currentStatus(data, runId);
  });
}

/** The run as the tracking view derives it. Call it with the shared queue held. */
async function trackedRun(data: DataLayer, runId: string): Promise<BatchTrackedRow> {
  const row = await batchTracking(data).get(runId);
  if (!row) throw new Error(`no batch run ${runId}`);
  return row;
}
const currentStatus = async (data: DataLayer, runId: string): Promise<string> => (await trackedRun(data, runId)).derived_status;

/** Mark a run failed. Returns the run's status, which differs when it was already settled or cancelled. */
export function failBatch(data: DataLayer, runId: string, error: string): Promise<string> {
  return settleOrReplay(data, runId, { status: "failed", error }, new Date().toISOString());
}

/** A list of names from the agent, or null when any part of it is unreadable or it is too long: a partial
 *  footprint hides conflicts. An absent list is empty. */
function strings(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return null;
  const out = new Set<string>();
  for (const s of v) {
    if (typeof s !== "string") return null;
    const name = s.trim().replace(/^\.?\//, "");
    if (name !== "") out.add(name);
  }
  return out.size > MAX_FOOTPRINT_ENTRIES ? null : [...out];
}

/** One issue's prediction, or null when it can't be trusted to be complete (see {@link strings}), names an
 *  area the repository does not declare, or names nothing at all. */
function footprintOf(issue: number, e: Record<string, unknown>, policy: BatchPolicy): Footprint | null {
  const files = strings(e.files);
  const areas = strings(e.areas);
  if (files === null || areas === null || files.length + areas.length === 0) return null;
  if (!areas.every((a) => Object.hasOwn(policy.areas ?? {}, a))) return null;
  const c = e.confidence;
  return { issue, files, areas, confidence: typeof c === "number" && c >= 0 && c <= 1 ? c : null };
}

/** The usable predictions in an agent's answer. An unusable entry, or two entries for one issue, leaves
 *  that issue out, so it is scheduled as "unknown" (conflicting with every other one). */
export function parseFootprints(raw: unknown, issues: readonly number[], policy: BatchPolicy): Footprint[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const out = new Map<number, Footprint | null>();
  for (const e of Array.isArray(value) ? value : []) {
    if (!isRecord(e)) continue;
    const ref = typeof e.issue === "string" ? /(?:^|#)(\d+)$/.exec(e.issue.trim())?.[1] : e.issue;
    const issue = Number(ref);
    if (!issues.includes(issue)) continue;
    out.set(issue, out.has(issue) ? null : footprintOf(issue, e, policy));
  }
  return [...out.values()].filter((f) => f !== null).sort((a, b) => a.issue - b.issue);
}

/** Thrown inside the staging transaction when the run was settled or cancelled first: rolls the stage back. */
class BatchSettledError extends Error {}

/** Turn the agent's predictions into a schedule and, unless the run is plan-only, stage it. Returns the
 *  run's status. The outcome commits in the staging transaction, fenced on the run still planning, so a
 *  redelivered job replays it and never stages again (the operator may have dismissed or dispatched the
 *  proposal, or staged a newer one, since). */
export async function recordBatchPlan(data: DataLayer, runId: string, rawFootprints: unknown, now: Date = new Date()): Promise<string> {
  const row = await serialSection(() => trackedRun(data, runId));
  if (row.derived_status !== "planning") return row.derived_status;
  const issues: BatchIssueInfo[] = JSON.parse(row.issues);
  const policy: BatchPolicy = JSON.parse(row.policy);
  const footprints = parseFootprints(rawFootprints, issues.map((i) => i.number), policy);
  if (footprints.length === 0) {
    return failBatch(data, runId, "the footprint agent returned no usable prediction");
  }
  const byIssue = new Map(footprints.map((f) => [f.issue, f]));
  const plan = scheduleBatch(
    issues.map((i): BatchIssue => ({ number: i.number, labels: i.labels, footprint: byIssue.get(i.number) ?? null })),
    policy,
    row.max_parallel,
  );
  const at = now.toISOString();
  const planned = { footprints: JSON.stringify(footprints), plan: JSON.stringify(plan) };
  const fail = (errors: readonly { message: string }[]) =>
    settleOrReplay(data, runId, { ...planned, status: "failed", error: errors.map((e) => e.message).join("; ") }, at);
  if (row.plan_only === 1) return settleOrReplay(data, runId, { ...planned, status: "planned" }, at);
  const preview = await previewIssueIntent(batchIntent(plan, { name: row.name, repository: row.repo, baseBranch: row.base_branch }));
  if (!preview.ok) return fail(preview.errors);
  const graph = preview.lowered.graph;
  try {
    const staged = await compileAndStageDeliveryGraph(data, graph, JSON.stringify(graph), row.origin, async (t, digest, stageSeq) => {
      const outcome = { ...planned, status: "staged", digest, review_url: proposalReviewUrl(digest, row.origin) };
      if (!(await settleBatch(t, runId, outcome, at))) throw new BatchSettledError(`batch run ${runId} is no longer planning`);
      await t.exec("INSERT INTO batch_graphs (digest, stage_seq, batch_run_id) VALUES (?, ?, ?)", [digest, stageSeq, runId]);
      for (const f of footprints) {
        await t.exec(
          `INSERT INTO issue_footprints (issue_key, repo, issue_number, run_id, footprint, policy, predicted_at) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(issue_key) DO UPDATE SET run_id = excluded.run_id, footprint = excluded.footprint, policy = excluded.policy,
               predicted_at = excluded.predicted_at, checked_at = NULL, pr_key = NULL, predicted_units = NULL, actual_units = NULL,
               hit_units = NULL, compared_at = NULL`,
          [`${row.repo}#${f.issue}`, row.repo, f.issue, runId, JSON.stringify(f), row.policy, at],
        );
      }
    });
    return staged.ok ? "staged" : fail(staged.body.errors);
  } catch (err) {
    if (!(err instanceof BatchSettledError)) throw err;
    return serialSection(() => currentStatus(data, runId));
  }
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
  const rows = await data.open().query<BatchTrackedRow>(`SELECT * FROM "${trackingTargetFor("batch_runs").view}" ORDER BY created_at DESC LIMIT 50`);
  return rows.map(batchSummary);
}

// ── Feedback: prediction versus actual ───────────────────────────────────────────────────────────

/** Compare pending predictions with the files their merged PRs changed. Idempotent and bounded: each
 *  issue is looked at every {@link COMPARE_EVERY_MS} until its PR merges or the window closes. */
export async function pollFootprintActuals(data: DataLayer, github: BatchGithub, now: Date = new Date()): Promise<number> {
  const at = now.toISOString();
  const db = data.open();
  const pending = await serialSection(() => db.query<FootprintRow>(
    `SELECT * FROM issue_footprints
      WHERE compared_at IS NULL AND predicted_at > ? AND (checked_at IS NULL OR checked_at < ?)
      ORDER BY checked_at IS NOT NULL, checked_at, issue_key LIMIT ?`,
    [new Date(now.getTime() - COMPARE_WINDOW_MS).toISOString(), new Date(now.getTime() - COMPARE_EVERY_MS).toISOString(), COMPARE_PER_PASS],
  ));
  let compared = 0;
  for (const row of pending) {
    // Stamp first: an issue whose read fails waits its turn instead of blocking the others.
    await serialSection(() => db.exec("UPDATE issue_footprints SET checked_at = ? WHERE issue_key = ?", [at, row.issue_key]));
    try {
      const pr = await github.mergedPr(row.repo, row.issue_number, row.predicted_at);
      const files = pr === null ? null : await github.prFiles(row.repo, pr);
      if (pr === null || files === null) continue;
      const footprint: Footprint = JSON.parse(row.footprint);
      const policy: BatchPolicy = JSON.parse(row.policy);
      const predicted = footprintUnits(footprint, policy);
      const actual = new Set(footprintUnits({ ...footprint, files, areas: [] }, policy));
      const { changed } = await serialSection(() => db.exec(
        // Fenced on `predicted_at`: a re-plan during the read owns the row now.
        `UPDATE issue_footprints SET pr_key = ?, predicted_units = ?, actual_units = ?, hit_units = ?, compared_at = ?
          WHERE issue_key = ? AND predicted_at = ?`,
        [`${row.repo}#${pr}`, predicted.length, actual.size, predicted.filter((u) => actual.has(u)).length, at, row.issue_key, row.predicted_at],
      ));
      compared += changed;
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
  // Aggregated in SQL: `/status` is a hot endpoint and the table keeps every prediction ever made.
  const [t] = await data.open().query<{ compared: number; hits: number; actual: number; predicted: number }>(
    `SELECT COUNT(*) AS compared, COALESCE(SUM(hit_units), 0) AS hits, COALESCE(SUM(actual_units), 0) AS actual,
            COALESCE(SUM(predicted_units), 0) AS predicted
       FROM issue_footprints WHERE compared_at IS NOT NULL`,
  );
  const share = (of: number) => (of === 0 ? null : Math.round((t.hits / of) * 1000) / 1000);
  return { compared: t.compared, hitRate: share(t.actual), precision: share(t.predicted) };
}
