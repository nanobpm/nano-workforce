// Compute attribution (issue #1558, part of #1551): the ONE derived read that attributes the measured
// cost of foreground Bash commands (the `compute_command_usage` projection, app/computeCollect.ts) to
// agents, deliveries, workflow stages and command purposes. The per-agent and per-delivery API reads
// (`getComputeAgent`, `getComputeDelivery`, `getComputeDeliveries`), `d8ctl nwf compute …` and the
// Velocity compute panel all call these functions — there is no second aggregation.
//
// Correlation uses EXISTING identifiers only:
//   - activation: `activation_key` (jobLeaseToken/jobKey) and `job_key` → `agentic_correlation` (host,
//     worker identity);
//   - process lineage: `process_instance_key` / `root_process_instance_key` → `delivery_units.process_key`
//     (a plan-task lifts to its parent epic) and `pull_requests.process_key`;
//   - feature/PR: a PR whose `pr_key` a delivery unit carries rolls up to that unit;
//   - round: `rounds.process_instance_key` + the round's [started_at, ended_at] window;
//   - repository: the unit's / PR's `repo`.
// The model is NOT recorded by any existing identifier, so it is reported as `null` (unknown), never
// guessed.
//
// Invariants:
//   - Each execution (one history item) is attributed to AT MOST ONE delivery, so it contributes once.
//     Executions with no resolvable linkage are reported as `unattributed`, never dropped and never
//     merged into a delivery.
//   - Stage (where in the workflow) and purpose (the command kind: build/test/check/…) are SEPARATE
//     breakdowns of the SAME total: Σ stages = Σ purposes = total. Verification is a purpose, not a
//     stage, so it can never be counted twice.
//   - Unknown is not zero: a CPU figure is `null` when no execution in the bucket was measured, and
//     coverage (measured vs unmeasured by reason) is reported beside every total.
//   - Superseded (DISCARDED) and in-flight (PENDING) attempts COUNT; their split is reported by
//     attempt status. A status change is an upsert in the projection, so it never double counts.
import type { SqliteDb } from "@nanobpm/urban";
import { DELIVERY_UNIT_TERMINAL_STATUSES } from "./deliveryUnitStatus.ts";
import { PR_TERMINAL_STATUSES } from "./pullRequestReadModel.ts";

/** The cohort windows of the per-merged-PR / per-completed-feature report. */
export const COMPUTE_RANGES = ["24h", "7d", "30d", "90d"] as const;
export type ComputeRange = (typeof COMPUTE_RANGES)[number];
export const RANGE_MS: Record<ComputeRange, number> = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000, "90d": 90 * 86_400_000 };

export function parseComputeRange(raw: string | null | undefined): ComputeRange | null {
  const v = (raw ?? "7d").trim();
  return COMPUTE_RANGES.find((r) => r === v) ?? null;
}

/** Workflow stages (where the command ran). `unknown` = no process definition recorded. */
export const COMPUTE_STAGES = ["plan", "implement", "review", "fix-ci", "rebase", "merge", "retro", "escalation", "maintenance", "other", "unknown"] as const;
export type ComputeStage = (typeof COMPUTE_STAGES)[number];

const STAGE_BY_PROCESS: Record<string, ComputeStage> = {
  "plan-fanout": "plan",
  "batch-plan": "plan",
  feature: "implement",
  "implement-cell": "implement",
  "convergence-loop": "review",
  "converge-cell": "review",
  "followup-review": "review",
  "merge-cell": "merge",
  "integration-fix": "merge",
  "merge-loop": "merge",
  retro: "retro",
  "escalation-steward": "escalation",
  "human-escalation": "escalation",
  "delivery-human": "escalation",
  "friction-sweep": "maintenance",
  "issue-triage": "maintenance",
  "issue-labelling": "maintenance",
};

/** The ONE stage derivation from a process definition id and element id. */
export function computeStage(processDefinitionId: string | null, elementId: string | null): ComputeStage {
  const el = (elementId ?? "").toLowerCase();
  if (/fix[-_]?ci/.test(el)) return "fix-ci";
  if (el.includes("rebase")) return "rebase";
  // An explicit merge task (e.g. plan-fanout's `trial-merge`) is merge work in ANY process — it must
  // not fall to its host process's default stage and hide merge CPU under `plan`.
  if (/(^|[-_])merge([-_]|$)/.test(el)) return "merge";
  if (!processDefinitionId) return "unknown";
  const base = STAGE_BY_PROCESS[processDefinitionId];
  if (base) return base;
  if (el.includes("merge")) return "merge";
  if (el.includes("review") || el.includes("converge")) return "review";
  if (el.includes("plan")) return "plan";
  return "other";
}

/** Coverage of a bucket: how many executions carried a measurement, and why the others did not. */
export type ComputeCoverage = {
  executions: number;
  measured: number;
  unmeasured: { absent: number; unknown_version: number; malformed: number };
}

/** A bucket total. `cpuUs`/`wallUs` are `null` when no execution in it was measured (unknown ≠ 0). */
export type ComputeTotals = {
  executions: number;
  cpuUs: number | null;
  wallUs: number | null;
  /** The largest single-command OS max RSS — a peak, never a sum or concurrent fleet memory. */
  maxRssBytes: number | null;
  coverage: ComputeCoverage;
}

export type ComputeBucket = ComputeTotals & {
  key: string;
}

/** One delivery's (or one agent's) attribution breakdown. */
export type ComputeBreakdown = {
  totals: ComputeTotals;
  activations: number;
  agentInstances: number;
  byStage: ComputeBucket[];
  byPurpose: ComputeBucket[];
  byAttemptStatus: ComputeBucket[];
  byRound: ComputeBucket[];
  byHost: ComputeBucket[];
  /** The most expensive command CLASSES (family / kind / scope) — never raw commands. */
  topCommands: ComputeBucket[];
}

export type ComputeDeliveryRef = {
  /** `unit_id` of a delivery unit (`feature:…`, `epic:…`, `delivery-graph:…`) or `pr:<owner/repo#N>`. */
  deliveryId: string;
  kind: string;
  repo: string | null;
  title: string | null;
  prKey: string | null;
  /** The source status, verbatim. */
  status: string | null;
  state: "in_flight" | "completed";
}

export type ComputeDeliveryReport = ComputeDeliveryRef & ComputeBreakdown & {
  model: null;
}

export type ComputeAgentReport = ComputeBreakdown & {
  agentInstanceKey: string;
  processDefinitionId: string | null;
  elementId: string | null;
  /** The model is not recorded by any existing identifier: always unknown. */
  model: null;
  deliveries: (ComputeDeliveryRef & ComputeTotals)[];
  unattributed: ComputeTotals;
}

export type ComputeCohort = {
  /** The denominator population: deliveries that completed inside the window. */
  completed: number;
  /** Of those, how many have any attributed execution (the per-delivery denominator). */
  withExecutions: number;
  /** Of those, how many have at least one measured execution. */
  measured: number;
  cpuUs: number | null;
  /** `cpuUs / measured` — null when no completed delivery was measured. */
  cpuUsPer: number | null;
  coverage: ComputeCoverage;
}

export type ComputeDeliveriesReport = {
  since: ComputeRange;
  window: { from: string; to: string };
  deliveries: (ComputeDeliveryRef & ComputeTotals & { activations: number; lastExecutionAt: string | null })[];
  unattributed: ComputeTotals;
  /** CPU per merged PR: PRs whose `merged_at` falls in the window. */
  perMergedPr: ComputeCohort;
  /** CPU per completed feature: non-plan-task delivery units that reached a terminal status in the window. */
  perCompletedFeature: ComputeCohort;
  model: null;
}

// ── Loading & attribution ────────────────────────────────────────────────────────────────────

export interface UsageGroup {
  agent_instance_key: string;
  activation_key: string | null;
  job_key: string | null;
  process_instance_key: string | null;
  root_process_instance_key: string | null;
  process_definition_id: string | null;
  element_id: string | null;
  commit_status: string;
  command_family: string;
  command_kind: string;
  command_scope: string;
  measurement_state: string;
  produced_at: string | null;
  n: number;
  measured: number;
  cpu: number | null;
  wall: number | null;
  rss: number | null;
  first_at: string | null;
  last_at: string | null;
}

const GROUP_COLS =
  "agent_instance_key, activation_key, job_key, process_instance_key, root_process_instance_key, process_definition_id, element_id, commit_status, command_family, command_kind, command_scope, measurement_state, produced_at";

export function loadGroups(db: SqliteDb, where = "", params: unknown[] = []): UsageGroup[] {
  return db.all<UsageGroup>(
    `SELECT ${GROUP_COLS}, COUNT(*) AS n,
       SUM(CASE WHEN measurement_state = 'measured' THEN 1 ELSE 0 END) AS measured,
       SUM(cpu_us) AS cpu, SUM(wall_us) AS wall, MAX(max_rss_bytes) AS rss,
       MIN(produced_at) AS first_at, MAX(produced_at) AS last_at
     FROM compute_command_usage ${where} GROUP BY ${GROUP_COLS}`,
    params,
  );
}

interface UnitRow {
  unit_id: string;
  kind: string;
  parent_unit_id: string | null;
  repo: string | null;
  title: string | null;
  pr_key: string | null;
  process_key: string | null;
  delivery_status: string | null;
  status: string | null;
  engine_completed_at: string | null;
}
interface PrRow {
  pr_key: string;
  repo: string;
  title: string | null;
  status: string;
  process_key: string | null;
  merged_at: string | null;
}
interface RoundRow {
  pr_key: string;
  round_no: number;
  process_instance_key: string;
  started_at: string;
  ended_at: string | null;
}
interface CorrRow {
  job_key: string;
  host: string | null;
}

// The canonical terminal vocabularies — never a local copy that can drift.
const UNIT_TERMINAL: ReadonlySet<string> = new Set(DELIVERY_UNIT_TERMINAL_STATUSES);
const PR_TERMINAL: ReadonlySet<string> = new Set(PR_TERMINAL_STATUSES);
/** urban's canonical engine instance-state sidecar (`_urban_instance_state`, ADR 0065). */
const INSTANCE_STATE_TABLE = "_urban_instance_state";
interface EngineEndRow {
  process_instance_key: string;
  state: string;
  updated_at: string;
}

/** The lineage lookups, read once per request from existing tables. */
export class AttributionIndex {
  readonly units = new Map<string, UnitRow>();
  readonly prs = new Map<string, PrRow>();
  /** process key → the unit that OWNS it (not lifted), so its own PR survives the rollup. */
  private readonly unitByProcess = new Map<string, string>();
  private readonly unitByPr = new Map<string, string>();
  private readonly prByProcess = new Map<string, string>();
  private readonly roundsByProcess = new Map<string, RoundRow[]>();
  private readonly hostByJob = new Map<string, string>();
  /** Engine-settled instances (COMPLETED / TERMINATED) and the time they settled. The store only
   *  bumps `updated_at` on a state change, so for a settled instance it IS the terminal transition. */
  private readonly engineEnd = new Map<string, { state: string; at: string }>();

  constructor(db: SqliteDb) {
    const hasEngineState = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", [INSTANCE_STATE_TABLE])[0]?.n;
    if (hasEngineState)
      for (const e of db.all<EngineEndRow>(
        `SELECT process_instance_key, state, updated_at FROM ${INSTANCE_STATE_TABLE} WHERE state IN ('COMPLETED', 'TERMINATED')`,
      ))
        this.engineEnd.set(e.process_instance_key, { state: e.state, at: e.updated_at });
    for (const u of db.all<UnitRow>(
      "SELECT unit_id, kind, parent_unit_id, repo, title, pr_key, process_key, delivery_status, status, engine_completed_at FROM delivery_units",
    ))
      this.units.set(u.unit_id, u);
    for (const u of this.units.values()) {
      const top = this.top(u.unit_id);
      if (u.process_key && !this.unitByProcess.has(u.process_key)) this.unitByProcess.set(u.process_key, u.unit_id);
      if (u.pr_key && !this.unitByPr.has(u.pr_key)) this.unitByPr.set(u.pr_key, top);
    }
    // Issue #1624: an implement-cell child instance links to its plan task via `plan_task_processes`
    // (written by `pr.slice-branch`); plan-task units carry no `process_key` of their own. A link older
    // than the task row belongs to a prior run's task that a re-plan deleted and replaced under a
    // reused task id, so it never matches the replacement (PR 1906 review).
    for (const l of db.all<{ process_key: string; unit_id: string }>(
      `SELECT l.process_key AS process_key, 'plan-task:' || t.plan_key || '#' || MIN(t.task_index) AS unit_id
         FROM plan_task_processes l JOIN plan_tasks t ON t.plan_key = l.plan_key AND t.task_id = l.task_id AND l.created_at >= t.created_at
        GROUP BY l.process_key, t.plan_key`,
    ))
      if (this.units.has(l.unit_id) && !this.unitByProcess.has(l.process_key)) this.unitByProcess.set(l.process_key, l.unit_id);
    for (const p of db.all<PrRow>("SELECT pr_key, repo, title, status, process_key, merged_at FROM pull_requests")) {
      this.prs.set(p.pr_key, p);
      if (p.process_key) this.prByProcess.set(p.process_key, p.pr_key);
    }
    for (const r of db.all<RoundRow>(
      // One boundary per round: rounds are persisted at the END of the round (started_at and
      // ended_at are both the persistence time), so a round's execution interval is
      // (previous round's end, this round's end]. Escalation rows share a round_no; keep the last.
      `SELECT pr_key, round_no, process_instance_key, MIN(started_at) AS started_at, MAX(COALESCE(ended_at, started_at)) AS ended_at
         FROM rounds WHERE process_instance_key IS NOT NULL GROUP BY process_instance_key, pr_key, round_no ORDER BY ended_at, round_no`,
    )) {
      const list = this.roundsByProcess.get(r.process_instance_key) ?? [];
      list.push(r);
      this.roundsByProcess.set(r.process_instance_key, list);
      if (!this.prByProcess.has(r.process_instance_key)) this.prByProcess.set(r.process_instance_key, r.pr_key);
    }
    this.db = db;
  }

  private readonly db: SqliteDb;

  /** Resolve hosts for ONLY the requested jobs (never a fleet-wide scan). `agentic_correlation` is
   *  keyed by job and last-write-wins, so it records only the host of the LAST lease. A job leased
   *  more than once (re-leased on another host) cannot say which host ran which activation, so its
   *  host is unknown — never charged to the latest host. Uses ix_compute_command_usage_job_activation. */
  primeHosts(jobKeys: Iterable<string | null>): void {
    const want = [...new Set([...jobKeys].filter((k): k is string => !!k && !this.hostByJob.has(k) && !this.hostChecked.has(k)))];
    for (let i = 0; i < want.length; i += 500) {
      const chunk = want.slice(i, i + 500);
      const ph = chunk.map(() => "?").join(",");
      for (const k of chunk) this.hostChecked.add(k);
      const multiLeased = new Set(
        this.db.all<{ job_key: string }>(
          `SELECT job_key FROM compute_command_usage WHERE job_key IN (${ph}) GROUP BY job_key HAVING COUNT(DISTINCT COALESCE(activation_key, '')) > 1`,
          chunk,
        ).map((r) => r.job_key),
      );
      for (const c of this.db.all<CorrRow>(`SELECT job_key, host FROM agentic_correlation WHERE host IS NOT NULL AND job_key IN (${ph})`, chunk))
        if (!multiLeased.has(c.job_key)) this.hostByJob.set(c.job_key, c.host ?? "");
    }
  }
  private readonly hostChecked = new Set<string>();

  /** A plan-task lifts to its parent epic: the delivery is the outermost unit. */
  private top(unitId: string): string {
    let id = unitId;
    for (let i = 0; i < 8; i++) {
      const parent = this.units.get(id)?.parent_unit_id;
      if (!parent || !this.units.has(parent)) break;
      id = parent;
    }
    return id;
  }

  /** The ONE delivery resolution of an execution: at most one delivery (each execution counts once). */
  resolve(g: Pick<UsageGroup, "process_instance_key" | "root_process_instance_key">): { deliveryId: string; prKey: string | null } | null {
    for (const key of [g.process_instance_key, g.root_process_instance_key]) {
      if (!key) continue;
      const source = this.unitByProcess.get(key);
      if (source) {
        // Roll up only the delivery id; the PR stays the originating unit's (else the outer one's).
        const deliveryId = this.top(source);
        return { deliveryId, prKey: this.units.get(source)?.pr_key ?? this.units.get(deliveryId)?.pr_key ?? null };
      }
      const pr = this.prByProcess.get(key);
      if (pr) {
        const owner = this.unitByPr.get(pr);
        return { deliveryId: owner ?? `pr:${pr}`, prKey: pr };
      }
    }
    return null;
  }

  /** The review round an execution fell in: the first persisted round whose end is at or after the
   *  execution (rounds persist at their end). An execution after the last persisted round (a round
   *  still in flight, or post-loop work) or without a timestamp has no round linkage and is kept in
   *  an explicit `round unknown` bucket rather than guessed or dropped. */
  round(g: Pick<UsageGroup, "process_instance_key" | "root_process_instance_key" | "first_at">): string | null {
    for (const key of [g.process_instance_key, g.root_process_instance_key]) {
      const rounds = key ? this.roundsByProcess.get(key) : undefined;
      if (!rounds?.length) continue;
      const at = g.first_at;
      const hit = at ? rounds.find((r) => at <= (r.ended_at ?? r.started_at)) : undefined;
      return hit ? `${hit.pr_key} round ${hit.round_no}` : `${rounds[0].pr_key} round unknown`;
    }
    // A known PR whose first round is not persisted yet: explicit unknown bucket, never dropped.
    for (const key of [g.process_instance_key, g.root_process_instance_key]) {
      const pr = key ? this.prByProcess.get(key) : undefined;
      if (pr) return `${pr} round unknown`;
    }
    return null;
  }

  /** When an engine instance settled, and whether it was terminated (cancelled) — engine truth. */
  private ended(processKey: string | null): { state: string; at: string } | null {
    return processKey ? (this.engineEnd.get(processKey) ?? null) : null;
  }

  /** A unit is complete when its canonical status is terminal OR its engine run was terminated. */
  unitCompleted(u: UnitRow): boolean {
    const status = u.delivery_status ?? u.status;
    return (!!status && UNIT_TERMINAL.has(status)) || this.ended(u.process_key)?.state === "TERMINATED";
  }

  /** The stable terminal-transition time of a completed unit: when its engine instance settled
   *  (falling back to the engine-completed marker). Never `updated_at`, which later edits such as an
   *  operator dismissal bump. `null` = completion time unknown, so it joins no cohort. */
  unitCompletedAt(u: UnitRow): string | null {
    if (!this.unitCompleted(u)) return null;
    // A feature's process ends at the convergence handoff, before its PR is reviewed and merged: the
    // delivery-terminal time is the linked PR's merge (or its run settling), not the handoff.
    const pr = u.pr_key ? this.prs.get(u.pr_key) : undefined;
    const prAt = pr ? (pr.merged_at ?? this.ended(pr.process_key)?.at ?? null) : null;
    if (prAt) return prAt;
    return this.ended(u.process_key)?.at ?? u.engine_completed_at ?? null;
  }

  private prCompleted(pr: PrRow): boolean {
    return PR_TERMINAL.has(pr.status) || !!pr.merged_at || this.ended(pr.process_key)?.state === "TERMINATED";
  }

  host(jobKey: string | null): string | null {
    if (!jobKey) return null;
    this.primeHosts([jobKey]);
    return this.hostByJob.get(jobKey) ?? null;
  }

  ref(deliveryId: string): ComputeDeliveryRef {
    const unit = this.units.get(deliveryId);
    if (unit) {
      const status = unit.delivery_status ?? unit.status;
      return {
        deliveryId,
        kind: unit.kind,
        repo: unit.repo,
        title: unit.title,
        prKey: unit.pr_key,
        status,
        state: this.unitCompleted(unit) ? "completed" : "in_flight",
      };
    }
    const prKey = deliveryId.startsWith("pr:") ? deliveryId.slice(3) : deliveryId;
    const pr = this.prs.get(prKey);
    return {
      deliveryId,
      kind: "pr",
      repo: pr?.repo ?? null,
      title: pr?.title ?? null,
      prKey,
      status: pr?.status ?? null,
      state: pr && this.prCompleted(pr) ? "completed" : "in_flight",
    };
  }

  /** Every process key that can resolve to `deliveryId` (for a bounded per-delivery read). */
  processKeysFor(deliveryId: string): string[] {
    const keys = new Set<string>();
    for (const [k, v] of this.unitByProcess) if (this.top(v) === deliveryId) keys.add(k);
    const prKeys = new Set<string>();
    if (deliveryId.startsWith("pr:")) prKeys.add(deliveryId.slice(3));
    for (const [pr, unit] of this.unitByPr) if (unit === deliveryId) prKeys.add(pr);
    for (const [k, pr] of this.prByProcess) if (prKeys.has(pr)) keys.add(k);
    return [...keys];
  }
}

// ── Aggregation ──────────────────────────────────────────────────────────────────────────────

export class Acc {
  executions = 0;
  measured = 0;
  cpu = 0;
  wall = 0;
  rss: number | null = null;
  absent = 0;
  unknownVersion = 0;
  malformed = 0;

  add(g: UsageGroup): void {
    this.executions += g.n;
    this.measured += g.measured;
    this.cpu += g.cpu ?? 0;
    this.wall += g.wall ?? 0;
    if (g.rss !== null && (this.rss === null || g.rss > this.rss)) this.rss = g.rss;
    if (g.measurement_state === "absent") this.absent += g.n;
    else if (g.measurement_state === "unknown_version") this.unknownVersion += g.n;
    else if (g.measurement_state === "malformed") this.malformed += g.n;
  }

  coverage(): ComputeCoverage {
    return { executions: this.executions, measured: this.measured, unmeasured: { absent: this.absent, unknown_version: this.unknownVersion, malformed: this.malformed } };
  }

  totals(): ComputeTotals {
    const known = this.measured > 0;
    return { executions: this.executions, cpuUs: known ? this.cpu : null, wallUs: known ? this.wall : null, maxRssBytes: known ? this.rss : null, coverage: this.coverage() };
  }
}

class Buckets {
  private readonly map = new Map<string, Acc>();
  add(key: string, g: UsageGroup): void {
    const acc = this.map.get(key) ?? new Acc();
    acc.add(g);
    this.map.set(key, acc);
  }
  list(limit?: number): ComputeBucket[] {
    const out = [...this.map].map(([key, acc]) => ({ key, ...acc.totals() }));
    out.sort((a, b) => (b.cpuUs ?? -1) - (a.cpuUs ?? -1) || b.executions - a.executions || a.key.localeCompare(b.key));
    return limit === undefined ? out : out.slice(0, limit);
  }
}

export const TOP_COMMANDS = 5;

function breakdown(groups: UsageGroup[], index: AttributionIndex): ComputeBreakdown {
  const total = new Acc();
  const stage = new Buckets();
  const purpose = new Buckets();
  const attempt = new Buckets();
  const round = new Buckets();
  const host = new Buckets();
  const commands = new Buckets();
  const activations = new Set<string>();
  const agents = new Set<string>();
  index.primeHosts(groups.map((g) => g.job_key));
  for (const g of groups) {
    total.add(g);
    stage.add(computeStage(g.process_definition_id, g.element_id), g);
    purpose.add(g.command_kind, g);
    attempt.add(g.commit_status, g);
    const r = index.round(g);
    if (r) round.add(r, g);
    host.add(index.host(g.job_key) ?? "unknown", g);
    commands.add(`${g.command_family} / ${g.command_kind} / ${g.command_scope}`, g);
    activations.add(`${g.agent_instance_key}:${g.activation_key ?? g.job_key ?? "?"}`);
    agents.add(g.agent_instance_key);
  }
  return {
    totals: total.totals(),
    activations: activations.size,
    agentInstances: agents.size,
    byStage: stage.list(),
    byPurpose: purpose.list(),
    byAttemptStatus: attempt.list(),
    byRound: round.list(),
    byHost: host.list(),
    topCommands: commands.list(TOP_COMMANDS),
  };
}

/** The per-delivery read. `null` when the delivery is unknown to every lineage table. */
export function computeDeliveryReport(db: SqliteDb, deliveryId: string): ComputeDeliveryReport | null {
  const index = new AttributionIndex(db);
  const prKey = deliveryId.startsWith("pr:") ? deliveryId.slice(3) : null;
  if (!index.units.has(deliveryId) && !(prKey && index.prs.has(prKey))) return null;
  const keys = index.processKeysFor(deliveryId);
  const groups = keys.length
    ? loadGroups(db, `WHERE process_instance_key IN (${keys.map(() => "?").join(",")}) OR root_process_instance_key IN (${keys.map(() => "?").join(",")})`, [...keys, ...keys])
    : [];
  // A row whose own process instance resolves elsewhere is not this delivery's (counted once).
  const mine = groups.filter((g) => index.resolve(g)?.deliveryId === deliveryId);
  return { ...index.ref(deliveryId), ...breakdown(mine, index), model: null };
}

/** The per-agent read. `null` when the projection has no execution of the agent instance. */
export function computeAgentReport(db: SqliteDb, agentInstanceKey: string): ComputeAgentReport | null {
  const groups = loadGroups(db, "WHERE agent_instance_key = ?", [agentInstanceKey]);
  if (!groups.length) return null;
  const index = new AttributionIndex(db);
  const per = new Map<string, Acc>();
  const unattributed = new Acc();
  for (const g of groups) {
    const d = index.resolve(g);
    if (!d) {
      unattributed.add(g);
      continue;
    }
    const acc = per.get(d.deliveryId) ?? new Acc();
    acc.add(g);
    per.set(d.deliveryId, acc);
  }
  return {
    agentInstanceKey,
    processDefinitionId: groups[0].process_definition_id,
    elementId: groups[0].element_id,
    model: null,
    ...breakdown(groups, index),
    deliveries: [...per].map(([id, acc]) => ({ ...index.ref(id), ...acc.totals() })),
    unattributed: unattributed.totals(),
  };
}

function cohort(members: Set<string>, accs: Map<string, Acc>): ComputeCohort {
  const total = new Acc();
  let withExecutions = 0;
  let measured = 0;
  for (const id of members) {
    const acc = accs.get(id);
    if (!acc) continue;
    withExecutions += 1;
    if (acc.measured > 0) measured += 1;
    total.executions += acc.executions;
    total.measured += acc.measured;
    total.cpu += acc.cpu;
    total.absent += acc.absent;
    total.unknownVersion += acc.unknownVersion;
    total.malformed += acc.malformed;
  }
  const cpuUs = total.measured > 0 ? total.cpu : null;
  return { completed: members.size, withExecutions, measured, cpuUs, cpuUsPer: cpuUs !== null && measured > 0 ? Math.round(cpuUs / measured) : null, coverage: total.coverage() };
}

/** The list read: every delivery with executions, unattributed cost, and the completion cohorts. */
export function computeDeliveriesReport(db: SqliteDb, opts: { since: ComputeRange; nowMs: number }): ComputeDeliveriesReport {
  const index = new AttributionIndex(db);
  const fromIso = new Date(opts.nowMs - RANGE_MS[opts.since]).toISOString();
  const toIso = new Date(opts.nowMs).toISOString();
  const byDelivery = new Map<string, { acc: Acc; activations: Set<string>; last: string | null }>();
  const byPr = new Map<string, Acc>();
  const unattributed = new Acc();
  for (const g of loadGroups(db)) {
    const d = index.resolve(g);
    if (!d) {
      unattributed.add(g);
      continue;
    }
    const e = byDelivery.get(d.deliveryId) ?? { acc: new Acc(), activations: new Set<string>(), last: null };
    e.acc.add(g);
    e.activations.add(`${g.agent_instance_key}:${g.activation_key ?? g.job_key ?? "?"}`);
    if (g.last_at && (!e.last || g.last_at > e.last)) e.last = g.last_at;
    byDelivery.set(d.deliveryId, e);
    if (d.prKey) {
      const acc = byPr.get(d.prKey) ?? new Acc();
      acc.add(g);
      byPr.set(d.prKey, acc);
    }
  }
  const mergedPrs = new Set<string>();
  for (const p of index.prs.values()) if (p.merged_at && p.merged_at >= fromIso && p.merged_at <= toIso) mergedPrs.add(p.pr_key);
  const completedFeatures = new Set<string>();
  for (const u of index.units.values()) {
    if (u.kind === "plan-task") continue;
    const at = index.unitCompletedAt(u);
    if (at && at >= fromIso && at <= toIso) completedFeatures.add(u.unit_id);
  }
  const accs = new Map([...byDelivery].map(([k, v]) => [k, v.acc]));
  const deliveries = [...byDelivery].map(([id, e]) => ({ ...index.ref(id), ...e.acc.totals(), activations: e.activations.size, lastExecutionAt: e.last }));
  deliveries.sort((a, b) => (b.lastExecutionAt ?? "").localeCompare(a.lastExecutionAt ?? "") || a.deliveryId.localeCompare(b.deliveryId));
  return {
    since: opts.since,
    window: { from: fromIso, to: toIso },
    deliveries,
    unattributed: unattributed.totals(),
    perMergedPr: cohort(mergedPrs, byPr),
    perCompletedFeature: cohort(completedFeatures, accs),
    model: null,
  };
}
