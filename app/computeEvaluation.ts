// Guidance cohort evaluation (issue #1563, part of #1551): the ONE operator report comparing the
// baseline, control and advisory cohorts of delivery-graph runs on cost per successful delivery and
// quality. `getComputeEvaluation` and `d8ctl … compute evaluation` both call this function.
//
// Population and grouping:
//   - A run is a delivery-graph run LAUNCHED inside the explicit window (`delivery_graph_runs.created_at`).
//   - Runs are grouped by ASSIGNMENT (intention to treat), never by exposure: `control` and `advisory`
//     (the experiment's `treatment` arm) come from `compute_guidance_exposures`; a run with no exposure
//     rows was dispatched with guidance disabled and is `baseline`. Actual exposure (seeded AND the
//     node's job activated) is reported beside each arm, never used to regroup.
//   - Only activation-guidance versions are evaluated. A run whose rows carry another experiment's
//     version (compiler, caching …) or more than one arm/version is EXCLUDED and counted, never mixed in.
//
// Accounting (every attempt counts):
//   - CPU is every attributed execution of the run (the graph's own process instances AND its member
//     PRs' — `pull_requests.root_request_key = run_key`), including superseded and in-flight attempts
//     and the CPU of failed and unfinished runs. Cost per successful delivery divides the WHOLE arm's
//     measured CPU by its successful runs; with zero successes it is `null`, never 0 or infinity.
//   - Unknown is not zero: CPU is `null` when nothing was measured, with coverage beside it. AI credits
//     and the model are not recorded by any existing identifier, so they are `null` with a reason.
//
// Inference: control vs advisory is a randomized (hash-of-run-key) comparison; anything against
// baseline is OBSERVATIONAL (different time, load and code) and is labelled `causal: false`. Arms and
// segments below `minSample` runs are flagged `insufficient` and their comparison is withheld.
import type { SqliteDb } from "@nanobpm/urban";
import { ACTIVATION_GUIDANCE_VERSION } from "./computeActivationGuidance.ts";
import { Acc, AttributionIndex, type ComputeCoverage, type ComputeRange, computeStage, loadGroups, RANGE_MS, type UsageGroup } from "./computeAttribution.ts";
import { MAX_LAG_MS } from "./computeGuidance.ts";
import { type ComputeCollection, computeCollection } from "./computeUsage.ts";

export const EVALUATION_VERSION = 1;
/** The default minimum runs per arm (and per segment) before a figure is compared. */
export const DEFAULT_MIN_SAMPLE = 10;
/** Every activation-guidance template version shares this prefix (`activation.v1+profile.vN`). */
const ACTIVATION_PREFIX = ACTIVATION_GUIDANCE_VERSION.split(".")[0] ?? "activation";

export const EVALUATION_ARMS = ["baseline", "control", "advisory"] as const;
export type EvaluationArm = (typeof EVALUATION_ARMS)[number];

/** Delivery-unit statuses that are a successful delivery. Other terminal statuses are failures. */
const SUCCESS: ReadonlySet<string> = new Set(["merged", "done", "converged"]);

export const EVALUATION_CAVEAT =
  "Control vs advisory is a randomized per-delivery assignment, analysed by assignment (intention to treat); a difference is an estimate with the shown sample sizes, not proof. Any comparison with baseline is observational (different period, load and code) and makes no causal claim. Compiler, caching and other experiments are excluded, not mixed in.";

export type EvaluationFlag = "insufficient-sample" | "zero-successes" | "no-measurement" | "low-coverage" | "unfinished-runs";

export type EvaluationMetrics = {
  runs: number;
  outcomes: { succeeded: number; failed: number; unfinished: number };
  /** Measured CPU across every attempt of every run in the bucket (null = nothing measured). */
  cpuUs: number | null;
  /** `cpuUs / succeeded` — null with zero successes or no measurement. */
  cpuUsPerSuccess: number | null;
  /** Runs with at least one measured execution, and the execution-level coverage. */
  measuredRuns: number;
  coverage: ComputeCoverage;
  /** Launch → settled, over successful runs whose completion time is known. */
  elapsedMs: { median: number | null; n: number };
  aiCredits: { value: null; reason: "not-recorded" };
  /** Distinct fix-ci activations: a CI failure an agent had to remediate. */
  verificationFailures: number;
  /** Member-PR review rounds that addressed findings. */
  remediationRounds: number;
  escalations: { count: number; runs: number; rate: number | null };
  memberPrs: { total: number; merged: number; mergeRate: number | null };
  flags: EvaluationFlag[];
};

export type EvaluationArmReport = EvaluationMetrics & {
  arm: EvaluationArm;
  guidanceVersions: string[];
  /** Assigned vs actually exposed (seeded AND activated) nodes and runs. Zero for baseline/control. */
  exposure: { recordedNodes: number; seededNodes: number; exposedNodes: number; unknownActivationNodes: number; seededRuns: number; exposedRuns: number };
};

export type EvaluationSegment = { dimension: "repo" | "stage" | "model"; key: string; arms: Record<EvaluationArm, EvaluationSegmentArm> };
export type EvaluationSegmentArm = { runs: number; insufficient: boolean; cpuUs: number | null; cpuUsPerSuccess: number | null; succeeded: number };

export type EvaluationComparison = {
  a: EvaluationArm;
  b: EvaluationArm;
  design: "randomized" | "observational";
  causal: false;
  /** b relative to a: (b - a) / a of cost per successful delivery; null when withheld. */
  cpuPerSuccessDelta: number | null;
  withheld: string | null;
};

export type ComputeEvaluationReport = {
  version: number;
  since: ComputeRange;
  window: { from: string; to: string };
  minSample: number;
  population: { runs: number; excluded: { otherExperiment: number; mixedAssignment: number; unassigned: number } };
  arms: EvaluationArmReport[];
  comparisons: EvaluationComparison[];
  segments: EvaluationSegment[];
  model: { value: null; reason: "not-recorded" };
  /** The canonical collection health. While it is not `complete` (truncated, pending, errored, never
   *  ran) stored CPU may be a prefix, so every comparison is withheld as `incomplete-collection`; while
   *  its `lagMs` is unknown or exceeds `MAX_LAG_MS` (24 h, as in `computeGuidance`) stored CPU is stale,
   *  so every comparison is withheld as `stale-collection`. */
  collection: ComputeCollection;
  caveat: string;
};

interface RunRow {
  run_key: string;
  created_at: string;
  status: string;
  engine_mismatch: string | null;
}
interface ExposureRow {
  run_key: string;
  repo: string | null;
  cohort: string;
  guidance_version: string;
  seeded: number;
  /** 1/0 when the node's activation is known; null when the row has no compiled element (pre-#1563). */
  activated: number | null;
}

class RunAcc {
  readonly acc = new Acc();
  readonly fixCi = new Set<string>();
  readonly stages = new Map<string, Acc>();
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

const ratio = (n: number, d: number): number | null => (d > 0 ? n / d : null);

/** The usage groups of executions under any of `keys` (own or root instance), chunked to stay under
 *  SQLite's bound-parameter limit. A group matching across chunks is de-duplicated by identity. */
export function loadSelectedGroups(db: SqliteDb, keys: readonly string[]): UsageGroup[] {
  const out: UsageGroup[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < keys.length; i += 400) {
    const chunk = keys.slice(i, i + 400);
    const ph = chunk.map(() => "?").join(",");
    for (const g of loadGroups(db, `WHERE process_instance_key IN (${ph}) OR root_process_instance_key IN (${ph})`, [...chunk, ...chunk])) {
      const id = JSON.stringify(g);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(g);
    }
  }
  return out;
}

/** Run-level assignment evidence: the dispatch flag, or `mixed` when relaunches disagreed. */
export type GuidanceAssignment = boolean | "mixed";

/** Assign a run from its exposure rows and its run-level assignment evidence
 *  (`compute_guidance_assignments.guidance_enabled`, `null` when no row exists). A run with no exposure
 *  rows is `baseline` ONLY when its dispatch durably recorded guidance as disabled; with guidance enabled
 *  (a failed launch or exposure write) or no evidence at all it is `unassigned` and excluded — missing
 *  exposure rows never prove a run was guidance-disabled. */
export function assignArm(
  rows: readonly Pick<ExposureRow, "cohort" | "guidance_version">[],
  guidanceEnabled: GuidanceAssignment | null,
): EvaluationArm | "other-experiment" | "mixed-assignment" | "unassigned" {
  if (guidanceEnabled === "mixed") return "mixed-assignment";
  if (!rows.length) return guidanceEnabled === false ? "baseline" : "unassigned";
  // Disabled dispatch evidence contradicts retained activation exposures: never pool into an arm.
  if (guidanceEnabled === false) return "mixed-assignment";
  if (rows.some((r) => !r.guidance_version.startsWith(`${ACTIVATION_PREFIX}.`))) return "other-experiment";
  const cohorts = new Set(rows.map((r) => r.cohort));
  if (cohorts.size !== 1 || new Set(rows.map((r) => r.guidance_version)).size !== 1) return "mixed-assignment";
  const [c] = cohorts;
  if (c === "control") return "control";
  if (c === "treatment") return "advisory";
  return "mixed-assignment";
}

/** The evaluation report over runs launched in `[now - since, now]`. */
export function computeEvaluationReport(db: SqliteDb, opts: { since: ComputeRange; nowMs: number; minSample?: number }): ComputeEvaluationReport {
  const minSample = Math.max(1, Math.floor(opts.minSample ?? DEFAULT_MIN_SAMPLE));
  const fromIso = new Date(opts.nowMs - RANGE_MS[opts.since]).toISOString();
  const toIso = new Date(opts.nowMs).toISOString();
  const index = new AttributionIndex(db);

  const runs = db.all<RunRow>("SELECT run_key, created_at, status, engine_mismatch FROM delivery_graph_runs WHERE created_at >= ? AND created_at <= ?", [fromIso, toIso]);
  // Assignment and exposure evidence is read only for runs launched inside the window (never the
  // whole retained history), so unrelated historical runs add no report latency.
  const windowRuns = "SELECT run_key FROM delivery_graph_runs WHERE created_at >= ? AND created_at <= ?";
  const assignments = new Map<string, GuidanceAssignment>();
  for (const a of db.all<{ run_key: string; guidance_enabled: number }>(
    `SELECT run_key, guidance_enabled FROM compute_guidance_assignments WHERE run_key IN (${windowRuns})`,
    [fromIso, toIso],
  ))
    assignments.set(a.run_key, a.guidance_enabled === 0 ? false : a.guidance_enabled === 1 ? true : "mixed");
  const exposures = new Map<string, ExposureRow[]>();
  for (const e of db.all<ExposureRow>(
    `SELECT e.run_key, e.repo, e.cohort, e.guidance_version, e.seeded,
       CASE WHEN e.element_id IS NULL THEN NULL ELSE EXISTS (SELECT 1 FROM agent_job_activations a
         WHERE a.process_instance_key = e.process_instance_key AND a.activated_at IS NOT NULL
           AND substr(a.job_type, -length('@' || e.element_id || '_task')) = '@' || e.element_id || '_task') END AS activated
     FROM compute_guidance_exposures e WHERE e.run_key IN (${windowRuns})`,
    [fromIso, toIso],
  )) {
    const list = exposures.get(e.run_key) ?? [];
    list.push(e);
    exposures.set(e.run_key, list);
  }

  // Member PRs per run (the graph's downstream PRs) and the reverse lookup for CPU attribution.
  const memberPrs = new Map<string, { pr_key: string; status: string; merged_at: string | null }[]>();
  const runByPr = new Map<string, string>();
  for (const p of db.all<{ pr_key: string; status: string; merged_at: string | null; root_request_key: string }>(
    "SELECT pr_key, status, merged_at, root_request_key FROM pull_requests WHERE root_request_key IS NOT NULL",
  )) {
    const list = memberPrs.get(p.root_request_key) ?? [];
    list.push(p);
    memberPrs.set(p.root_request_key, list);
    runByPr.set(p.pr_key, p.root_request_key);
  }
  const roundsByPr = new Map<string, number>();
  for (const r of db.all<{ pr_key: string; n: number }>("SELECT pr_key, COUNT(*) AS n FROM (SELECT DISTINCT pr_key, COALESCE(process_instance_key, ''), round_no FROM rounds WHERE status = 'addressed') GROUP BY pr_key"))
    roundsByPr.set(r.pr_key, r.n);
  const escByPr = new Map<string, number>();
  for (const r of db.all<{ pr_key: string; n: number }>("SELECT pr_key, COUNT(*) AS n FROM escalations GROUP BY pr_key")) escByPr.set(r.pr_key, r.n);

  // Attribute every execution to at most one run (each execution counts once).
  const inWindow = new Set(runs.map((r) => r.run_key));
  const perRun = new Map<string, RunAcc>();
  // Read only the executions of the selected runs and their member PRs (every historical convergence
  // instance included) — never the whole retained history — and skip the read with no runs selected.
  const keys = new Set<string>();
  for (const runKey of inWindow) {
    for (const k of index.processKeysFor(`delivery-graph:${runKey}`)) keys.add(k);
    for (const p of memberPrs.get(runKey) ?? []) for (const k of index.processKeysFor(`pr:${p.pr_key}`)) keys.add(k);
  }
  for (const g of loadSelectedGroups(db, [...keys])) {
    const d = index.resolve(g);
    if (!d) continue;
    const runKey = d.deliveryId.startsWith("delivery-graph:") ? d.deliveryId.slice("delivery-graph:".length) : d.prKey ? runByPr.get(d.prKey) : undefined;
    if (!runKey || !inWindow.has(runKey)) continue;
    const r = perRun.get(runKey) ?? new RunAcc();
    r.acc.add(g);
    const stage = computeStage(g.process_definition_id, g.element_id);
    const sAcc = r.stages.get(stage) ?? new Acc();
    sAcc.add(g);
    r.stages.set(stage, sAcc);
    if (stage === "fix-ci") r.fixCi.add(`${g.agent_instance_key}:${g.activation_key ?? g.job_key ?? "?"}`);
    perRun.set(runKey, r);
  }

  type RunFacts = {
    runKey: string;
    arm: EvaluationArm;
    repo: string;
    outcome: "succeeded" | "failed" | "unfinished";
    elapsedMs: number | null;
    run: RunAcc;
    exposure: ExposureRow[];
    prs: { pr_key: string; status: string; merged_at: string | null }[];
  };
  const facts: RunFacts[] = [];
  const excluded = { otherExperiment: 0, mixedAssignment: 0, unassigned: 0 };
  for (const row of runs) {
    const exp = exposures.get(row.run_key) ?? [];
    const arm = assignArm(exp, assignments.get(row.run_key) ?? null);
    if (arm === "unassigned") {
      excluded.unassigned += 1;
      continue;
    }
    if (arm === "other-experiment") {
      excluded.otherExperiment += 1;
      continue;
    }
    if (arm === "mixed-assignment") {
      excluded.mixedAssignment += 1;
      continue;
    }
    const unit = index.units.get(`delivery-graph:${row.run_key}`);
    const prs = memberPrs.get(row.run_key) ?? [];
    const status = unit ? (unit.delivery_status ?? unit.status) : null;
    // A run held `running` over an engine state/element mismatch (#1494) is still live, whatever the
    // instance state says: the canonical run status overrides the TERMINATED/COMPLETED instance.
    const liveOverride = row.status === "running" && !!row.engine_mismatch;
    const completed = unit && !liveOverride ? index.unitCompleted(unit) : false;
    const outcome = !completed ? "unfinished" : status && SUCCESS.has(status) ? "succeeded" : "failed";
    const doneAt = unit && outcome === "succeeded" ? index.unitCompletedAt(unit) : null;
    const elapsed = doneAt ? Date.parse(doneAt) - Date.parse(row.created_at) : Number.NaN;
    // Graph units carry no repo: derive it from member PRs AND the run's exposure rows, so a run that
    // opened no PR still lands in its repository's segment.
    const repos = new Set([...prs.map((p) => index.prs.get(p.pr_key)?.repo), ...exp.map((e) => e.repo)].filter((r): r is string => !!r));
    const repo = unit?.repo ?? (repos.size === 1 ? [...repos][0] : repos.size > 1 ? "multiple" : "unknown");
    facts.push({
      runKey: row.run_key,
      arm,
      repo,
      outcome,
      elapsedMs: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
      run: perRun.get(row.run_key) ?? new RunAcc(),
      exposure: exp,
      prs,
    });
  }

  const metrics = (members: RunFacts[], accOf: (f: RunFacts) => Acc | undefined): EvaluationMetrics => {
    const total = new Acc();
    let measuredRuns = 0;
    let verificationFailures = 0;
    let remediationRounds = 0;
    let escCount = 0;
    let escRuns = 0;
    let prTotal = 0;
    let prMerged = 0;
    const outcomes = { succeeded: 0, failed: 0, unfinished: 0 };
    const elapsed: number[] = [];
    for (const f of members) {
      outcomes[f.outcome] += 1;
      const a = accOf(f);
      if (a) {
        total.executions += a.executions;
        total.measured += a.measured;
        total.cpu += a.cpu;
        total.wall += a.wall;
        total.absent += a.absent;
        total.unknownVersion += a.unknownVersion;
        total.malformed += a.malformed;
        if (a.measured > 0) measuredRuns += 1;
      }
      if (f.outcome === "succeeded" && f.elapsedMs !== null) elapsed.push(f.elapsedMs);
      verificationFailures += f.run.fixCi.size;
      let esc = 0;
      for (const p of f.prs) {
        remediationRounds += roundsByPr.get(p.pr_key) ?? 0;
        esc += escByPr.get(p.pr_key) ?? 0;
        prTotal += 1;
        if (p.status === "merged" || p.merged_at) prMerged += 1;
      }
      escCount += esc;
      if (esc > 0) escRuns += 1;
    }
    const totals = total.totals();
    const cpuUs = totals.cpuUs;
    const flags: EvaluationFlag[] = [];
    if (members.length < minSample) flags.push("insufficient-sample");
    if (outcomes.succeeded === 0) flags.push("zero-successes");
    if (cpuUs === null) flags.push("no-measurement");
    else if (total.executions > 0 && total.measured / total.executions < 0.8) flags.push("low-coverage");
    if (outcomes.unfinished > 0) flags.push("unfinished-runs");
    return {
      runs: members.length,
      outcomes,
      cpuUs,
      cpuUsPerSuccess: cpuUs !== null && outcomes.succeeded > 0 ? Math.round(cpuUs / outcomes.succeeded) : null,
      measuredRuns,
      coverage: totals.coverage,
      elapsedMs: { median: median(elapsed), n: elapsed.length },
      aiCredits: { value: null, reason: "not-recorded" },
      verificationFailures,
      remediationRounds,
      escalations: { count: escCount, runs: escRuns, rate: ratio(escRuns, members.length) },
      memberPrs: { total: prTotal, merged: prMerged, mergeRate: ratio(prMerged, prTotal) },
      flags,
    };
  };

  const arms: EvaluationArmReport[] = EVALUATION_ARMS.map((arm) => {
    const members = facts.filter((f) => f.arm === arm);
    const exposure = { recordedNodes: 0, seededNodes: 0, exposedNodes: 0, unknownActivationNodes: 0, seededRuns: 0, exposedRuns: 0 };
    const versions = new Set<string>();
    for (const f of members) {
      let seeded = 0;
      let exposed = 0;
      for (const e of f.exposure) {
        versions.add(e.guidance_version);
        exposure.recordedNodes += 1;
        if (e.seeded) seeded += 1;
        if (e.seeded && e.activated === null) exposure.unknownActivationNodes += 1;
        if (e.seeded && e.activated) exposed += 1;
      }
      exposure.seededNodes += seeded;
      exposure.exposedNodes += exposed;
      if (seeded) exposure.seededRuns += 1;
      if (exposed) exposure.exposedRuns += 1;
    }
    return { arm, guidanceVersions: [...versions].sort(), exposure, ...metrics(members, (f) => f.run.acc) };
  });
  const byArm = new Map(arms.map((a) => [a.arm, a]));

  const collection = computeCollection(db, opts.nowMs);
  const compare = (a: EvaluationArm, b: EvaluationArm, design: EvaluationComparison["design"]): EvaluationComparison => {
    const x = byArm.get(a);
    const y = byArm.get(b);
    let withheld: string | null = null;
    if (!x || !y || x.runs < minSample || y.runs < minSample) withheld = "insufficient-sample";
    else if (x.cpuUsPerSuccess === null || y.cpuUsPerSuccess === null) withheld = x.outcomes.succeeded === 0 || y.outcomes.succeeded === 0 ? "zero-successes" : "no-measurement";
    else if (x.cpuUsPerSuccess === 0) withheld = "zero-baseline-cost";
    else if (!collection.complete) withheld = "incomplete-collection";
    else if (collection.lagMs === null || collection.lagMs > MAX_LAG_MS) withheld = "stale-collection";
    const delta = withheld || !x?.cpuUsPerSuccess || y?.cpuUsPerSuccess == null ? null : (y.cpuUsPerSuccess - x.cpuUsPerSuccess) / x.cpuUsPerSuccess;
    return { a, b, design, causal: false, cpuPerSuccessDelta: delta, withheld };
  };

  // Segments: repo and stage, shown per arm only where the arm's segment is sufficiently sampled.
  const segments: EvaluationSegment[] = [];
  const segArm = (members: RunFacts[], accOf: (f: RunFacts) => Acc | undefined): EvaluationSegmentArm => {
    const m = metrics(members, accOf);
    const insufficient = members.length < minSample;
    return { runs: members.length, insufficient, cpuUs: insufficient ? null : m.cpuUs, cpuUsPerSuccess: insufficient ? null : m.cpuUsPerSuccess, succeeded: m.outcomes.succeeded };
  };
  const build = (dimension: EvaluationSegment["dimension"], key: string, pick: (f: RunFacts) => boolean, accOf: (f: RunFacts) => Acc | undefined) => {
    const of = (arm: EvaluationArm) => segArm(facts.filter((f) => f.arm === arm && pick(f)), accOf);
    segments.push({ dimension, key, arms: { baseline: of("baseline"), control: of("control"), advisory: of("advisory") } });
  };
  for (const repo of [...new Set(facts.map((f) => f.repo))].sort()) build("repo", repo, (f) => f.repo === repo, (f) => f.run.acc);
  const stages = new Set<string>();
  for (const f of facts) for (const s of f.run.stages.keys()) stages.add(s);
  for (const stage of [...stages].sort()) build("stage", stage, (f) => f.run.stages.has(stage), (f) => f.run.stages.get(stage));
  // The model is not recorded: one explicit unknown segment, never a guess.
  build("model", "unknown", () => true, (f) => f.run.acc);

  return {
    version: EVALUATION_VERSION,
    since: opts.since,
    window: { from: fromIso, to: toIso },
    minSample,
    population: { runs: facts.length, excluded },
    arms,
    comparisons: [compare("control", "advisory", "randomized"), compare("baseline", "control", "observational"), compare("baseline", "advisory", "observational")],
    segments,
    model: { value: null, reason: "not-recorded" },
    collection,
    caveat: EVALUATION_CAVEAT,
  };
}
