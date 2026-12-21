// Test economics (issue #1707): where measured test CPU goes, by repository, runner and verification
// scope. A DERIVED read over the ONE canonical compute-usage read (app/computeUsage.ts `computeRows`
// + `applyFilters`), so repository ownership (app/computeRepo.ts, #1705), the classifier's enums
// (app/commandClassifier.ts, #1706), the 24h/7d/30d/90d windows, the filters and the auth guard are
// shared with the Compute Usage summary/breakdown — never re-derived here.
//
// - One request reads the window ONCE: no per-repo requests, no transcript scans, no external calls.
//   Delivery linkage for "tests per merged PR" reuses app/computeAttribution.ts `AttributionIndex`.
// - Only enums and counters leave this module: never raw commands, argv, paths or output. The runner
//   signature is the classifier's command FAMILY (npm/node/cargo/jvm/…); a per-suite signature is NOT
//   recorded by the projection, so it is reported as an UNAVAILABLE dimension rather than invented.
// - Unmeasured is unknown, not zero: CPU/wall/RSS figures aggregate measured rows only and every
//   figure ships with its coverage. Unattributed tests stay in the `unknown` repository row.
// - Candidates are ADVISORY flags with transparent sample thresholds (`TEST_ECONOMICS_THRESHOLDS`).
//   They never claim savings or equivalence between scopes: workspace and targeted runs test
//   different populations, so their costs are shown side by side and never subtracted.
import type { SqliteDb } from "@nanobpm/urban";
import { AttributionIndex } from "./computeAttribution.ts";
import { normalizeRepo, REPO_SOURCES } from "./computeRepo.ts";
import type { ComputeCollection } from "./computeUsage.ts";
import { applyFilters, type ComputeFilters, type ComputeRange, type ComputeRow, computeCollection, computeRows, median, memoryOf, percentile, UNKNOWN, windowOf } from "./computeUsage.ts";

export const TEST_SCOPES = ["workspace", "package", "targeted", "unknown"] as const;
export type TestScope = (typeof TEST_SCOPES)[number];

/** Transparent sample thresholds for the advisory candidate flags. */
export const TEST_ECONOMICS_THRESHOLDS = {
  /** Minimum measured invocations of a (repo, runner, scope) before it can be flagged. */
  minSamples: 5,
  /** Minimum measurement coverage of that population before it can be flagged. */
  minCoverage: 0.5,
  /** Full-suite share of a runner's invocations at or above which targeted guidance is suggested. */
  fullSuiteShare: 0.5,
  /** Median CPU seconds of a targeted run at or above which the targeted path itself is expensive. */
  expensiveTargetedCpuSeconds: 60,
} as const;

/** Leaderboard row cap (repos are naturally bounded; the cap keeps the response bounded regardless). */
export const MAX_REPOS = 100;

/** Dimensions the projection does not record; reported as unavailable, never invented. */
export const UNAVAILABLE_DIMENSIONS = [
  { dimension: "suite", reason: "the projection stores only the classifier's runner family and scope, never a suite name or argv" },
  { dimension: "model", reason: "no existing identifier records the model of a command" },
] as const;

export type TestStats = {
  commands: number;
  measured: number;
  coverage: number | null;
  cpuSeconds: number | null;
  medianCpuSeconds: number | null;
  p95CpuSeconds: number | null;
  medianWallSeconds: number | null;
  p95WallSeconds: number | null;
  p95RssBytes: number | null;
  /** Sampled memory-seconds (issue #1825; app/computeUsage.ts `memoryOf`): measured samples only,
   *  partial ones reported apart, never extrapolated. Null when nothing was sampled. */
  gibSeconds: number | null;
  partialGibSeconds: number | null;
  memorySampled: number;
  memoryPartial: number;
  memoryCoverage: number | null;
};

export type ScopeStats = TestStats & {
  scope: TestScope;
  /** Enough measured samples at enough coverage to be compared or flagged. */
  sufficient: boolean;
};

export type RunRepeats = {
  /** Distinct runs (process instance, else job) that ran at least one test. */
  runs: number;
  /** Runs that ran at least one full-suite (workspace) test. */
  fullSuiteRuns: number;
  /** Workspace test invocations per run — the full-suite frequency. */
  fullSuitePerRun: number | null;
  /** Runs that ran a test more than once. */
  runsWithRepeats: number;
  medianPerRun: number | null;
  maxPerRun: number | null;
  /** Test invocations with no run linkage at all (excluded from the per-run figures). */
  unlinked: number;
};

export type CandidateKind = "targeted-guidance" | "missing-light-path" | "expensive-targeted";

export type TestCandidate = {
  kind: CandidateKind;
  repo: string;
  runner: string;
  /** The counts the flag was raised on (same populations, never a cross-scope saving). */
  evidence: { workspaceMeasured: number; lightCommands: number; targetedMeasured: number; fullSuiteShare: number | null; targetedMedianCpuSeconds: number | null };
  text: string;
};

export type RepoTestEconomics = TestStats & {
  repo: string;
  /** False for the `unknown` row: tests whose repository could not be resolved. */
  attributed: boolean;
  repoSources: Record<string, number>;
  scopes: ScopeStats[];
  /** Workspace invocations / all test invocations. */
  fullSuiteShare: number | null;
  repeats: RunRepeats;
  /** Measured CPU of compound/unknown-kind commands in the same repo — may hide tests the classifier
   *  could not prove; it is NEVER charged to tests. */
  residual: { commands: number; measured: number; cpuSeconds: number | null };
  candidates: TestCandidate[];
};

export type DrillGroup = TestStats & {
  key: string;
  scope: TestScope | null;
};

export type TrendPoint = {
  t: string;
  commands: number;
  measured: number;
  cpuSeconds: number | null;
  /** measured | unmeasured (commands but none measured) | no-data (none recorded) | not-collected
   *  (after the collector's watermark: missing because not yet read, not because nothing ran). */
  state: "measured" | "unmeasured" | "no-data" | "not-collected";
};

export type TestEconomics = {
  since: ComputeRange;
  from: string;
  to: string;
  filters: ComputeFilters;
  thresholds: typeof TEST_ECONOMICS_THRESHOLDS;
  coverage: {
    testCommands: number;
    measured: number;
    measurementCoverage: number | null;
    attributed: number;
    attributionCoverage: number | null;
    residualCommands: number;
    residualCpuSeconds: number | null;
  };
  /** Ranked by measured test CPU (highest first; unmeasured last). Includes the `unknown` repo. */
  repos: RepoTestEconomics[];
  truncated: boolean;
  drilldown: {
    /** Scope of the drill-down: the `repo` filter when given, else every repository. */
    repo: string | null;
    byRunner: DrillGroup[];
    byStage: DrillGroup[];
    repeats: RunRepeats;
    perMergedPr: { mergedPrs: number; withTests: number; testCommands: number; measured: number; testCpuSeconds: number | null; testsPerMergedPr: number | null; cpuSecondsPerMergedPr: number | null };
    trend: { bucket: "hour" | "day"; points: TrendPoint[] };
  };
  unavailable: { dimension: string; reason: string }[];
  collection: ComputeCollection;
};

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const ratio = (a: number, b: number) => (b === 0 ? null : r6(a / b));

export function testStats(rows: readonly ComputeRow[]): TestStats {
  const cpu: number[] = [];
  const wall: number[] = [];
  const rss: number[] = [];
  for (const r of rows) {
    if (r.measurementState !== "measured") continue;
    cpu.push((r.cpuUs ?? 0) / 1e6);
    wall.push((r.wallUs ?? 0) / 1e6);
    if (r.maxRssBytes !== null) rss.push(r.maxRssBytes);
  }
  const measured = cpu.length;
  const round = (v: number | null) => (v === null ? null : r6(v));
  const mem = memoryOf(rows);
  return {
    commands: rows.length,
    measured,
    coverage: ratio(measured, rows.length),
    cpuSeconds: measured === 0 ? (rows.length === 0 ? 0 : null) : r6(cpu.reduce((a, b) => a + b, 0)),
    medianCpuSeconds: round(median(cpu)),
    p95CpuSeconds: round(percentile(cpu, 95)),
    medianWallSeconds: round(median(wall)),
    p95WallSeconds: round(percentile(wall, 95)),
    p95RssBytes: percentile(rss, 95),
    gibSeconds: mem.gibSeconds,
    partialGibSeconds: mem.partialGibSeconds,
    memorySampled: mem.memorySampled,
    memoryPartial: mem.memoryPartial,
    memoryCoverage: mem.memoryCoverage,
  };
}

function scopeOf(s: string): TestScope {
  return TEST_SCOPES.find((x) => x === s) ?? "unknown";
}

function scopeStats(rows: readonly ComputeRow[], scope: TestScope): ScopeStats {
  const s = testStats(rows);
  const t = TEST_ECONOMICS_THRESHOLDS;
  return { scope, ...s, sufficient: s.measured >= t.minSamples && (s.coverage ?? 0) >= t.minCoverage };
}

/** The run a test belongs to: its own process instance, else its root, else its job. */
function runOf(r: ComputeRow): string | null {
  return r.processKey ?? r.rootKey ?? r.runKey ?? null;
}

export function runRepeats(rows: readonly ComputeRow[]): RunRepeats {
  const per = new Map<string, { n: number; ws: number }>();
  let unlinked = 0;
  for (const r of rows) {
    const k = runOf(r);
    if (k === null) {
      unlinked++;
      continue;
    }
    const e = per.get(k) ?? { n: 0, ws: 0 };
    e.n++;
    if (r.scope === "workspace") e.ws++;
    per.set(k, e);
  }
  const counts = [...per.values()].map((e) => e.n);
  let ws = 0;
  let fullSuiteRuns = 0;
  let maxPerRun: number | null = null;
  for (const e of per.values()) {
    ws += e.ws;
    if (e.ws > 0) fullSuiteRuns++;
    if (maxPerRun === null || e.n > maxPerRun) maxPerRun = e.n;
  }
  return {
    runs: per.size,
    fullSuiteRuns,
    fullSuitePerRun: ratio(ws, per.size),
    runsWithRepeats: counts.filter((n) => n > 1).length,
    medianPerRun: median(counts),
    maxPerRun,
    unlinked,
  };
}

function groupBy<K extends string>(rows: readonly ComputeRow[], key: (r: ComputeRow) => K): Map<K, ComputeRow[]> {
  const m = new Map<K, ComputeRow[]>();
  for (const r of rows) {
    const k = key(r);
    const list = m.get(k) ?? [];
    list.push(r);
    m.set(k, list);
  }
  return m;
}

const byCpu = (a: TestStats & { key?: string; repo?: string }, b: TestStats & { key?: string; repo?: string }) =>
  (b.cpuSeconds ?? -1) - (a.cpuSeconds ?? -1) || b.commands - a.commands || (a.key ?? a.repo ?? "").localeCompare(b.key ?? b.repo ?? "");

/** The advisory flags for one repository, evaluated per runner so only one runner's own scopes are
 *  ever set side by side. Never a saving: the flag names a pattern, the evidence carries the counts. */
export function candidatesFor(repo: string, rows: readonly ComputeRow[], opts: { scopeFiltered?: boolean } = {}): TestCandidate[] {
  const t = TEST_ECONOMICS_THRESHOLDS;
  const out: TestCandidate[] = [];
  if (repo === UNKNOWN) return out;
  for (const [runner, rr] of [...groupBy(rows, (r) => r.command)].sort(([a], [b]) => a.localeCompare(b))) {
    if (runner === UNKNOWN || runner === "compound") continue;
    const ws = scopeStats(rr.filter((r) => r.scope === "workspace"), "workspace");
    const targeted = scopeStats(rr.filter((r) => r.scope === "targeted"), "targeted");
    const light = rr.filter((r) => r.scope === "targeted" || r.scope === "package").length;
    const known = ws.commands + light;
    const share = ratio(ws.commands, known);
    const evidence = { workspaceMeasured: ws.measured, lightCommands: light, targetedMeasured: targeted.measured, fullSuiteShare: share, targetedMedianCpuSeconds: targeted.medianCpuSeconds };
    // A scope filter removed the other scopes' evidence: absence/share flags would be fabricated.
    const absence = !opts.scopeFiltered;
    if (absence && ws.sufficient && light === 0)
      out.push({ kind: "missing-light-path", repo, runner, evidence, text: `${ws.measured} measured ${runner} full-suite test runs and no targeted or package run observed in this window — check whether a light test path exists and is documented.` });
    else if (absence && ws.sufficient && share !== null && share >= t.fullSuiteShare)
      out.push({ kind: "targeted-guidance", repo, runner, evidence, text: `${ws.commands} of ${known} scoped ${runner} test runs were full-suite although a light path is used — guidance towards targeted runs may apply. Costs of different test populations are not comparable.` });
    if (targeted.sufficient && (targeted.medianCpuSeconds ?? 0) >= t.expensiveTargetedCpuSeconds)
      out.push({ kind: "expensive-targeted", repo, runner, evidence, text: `Targeted ${runner} test runs have a median of ${targeted.medianCpuSeconds} CPU s over ${targeted.measured} measured runs — the targeted path itself is expensive.` });
  }
  return out;
}

function repoEntry(repo: string, tests: readonly ComputeRow[], residual: readonly ComputeRow[], scopeFiltered: boolean): RepoTestEconomics {
  const repoSources: Record<string, number> = Object.fromEntries(REPO_SOURCES.map((s) => [s, 0]));
  for (const r of tests) repoSources[r.repoSource] = (repoSources[r.repoSource] ?? 0) + 1;
  const scoped = groupBy(tests, (r) => scopeOf(r.scope));
  const res = testStats(residual);
  return {
    repo,
    attributed: repo !== UNKNOWN,
    ...testStats(tests),
    repoSources,
    scopes: TEST_SCOPES.map((s) => scopeStats(scoped.get(s) ?? [], s)),
    fullSuiteShare: ratio(scoped.get("workspace")?.length ?? 0, tests.length),
    repeats: runRepeats(tests),
    residual: { commands: res.commands, measured: res.measured, cpuSeconds: res.cpuSeconds },
    candidates: candidatesFor(repo, tests, { scopeFiltered }),
  };
}

function drill(rows: readonly ComputeRow[], key: (r: ComputeRow) => string, scoped: boolean): DrillGroup[] {
  return [...groupBy(rows, key)]
    .map(([k, g]): DrillGroup => ({ key: k, scope: scoped ? scopeOf(g[0]?.scope ?? UNKNOWN) : null, ...testStats(g) }))
    .sort(byCpu);
}

function trend(rows: readonly ComputeRow[], fromMs: number, toMs: number, bucketMs: number, collection: ComputeCollection): TrendPoint[] {
  const buckets = groupBy(rows, (r) => String(Math.floor(Date.parse(r.producedAt) / bucketMs) * bucketMs));
  // Intervals past the collector's read position are not "nothing ran": they are not collected yet.
  // The discovery watermark advances BEFORE history reads, so it proves collection only when the last
  // pass was complete (no partial/budget-exhausted/errored/pending reads). Otherwise nothing in the
  // window can be shown as "no data": empty intervals stay not-collected (fail closed).
  const collectedTo = collection.complete && collection.lagMs !== null ? toMs - collection.lagMs : fromMs;
  const out: TrendPoint[] = [];
  for (let b = Math.floor(fromMs / bucketMs) * bucketMs; b < toMs; b += bucketMs) {
    const g = buckets.get(String(b)) ?? [];
    const s = testStats(g);
    const state: TrendPoint["state"] = s.measured > 0 ? "measured" : g.length > 0 ? "unmeasured" : b + bucketMs > collectedTo ? "not-collected" : "no-data";
    out.push({ t: new Date(b).toISOString(), commands: s.commands, measured: s.measured, cpuSeconds: s.measured > 0 ? s.cpuSeconds : null, state });
  }
  return out;
}

const HOUR_MS = 3_600_000;

/** Cap the ranked leaderboard, reserving the last slot for the `unknown` row when present so
 *  unattributed tests never vanish from the board while counting in coverage. CPU order is kept. */
export function capRepos(all: readonly RepoTestEconomics[], max: number = MAX_REPOS): RepoTestEconomics[] {
  if (all.length <= max) return [...all];
  const top = all.slice(0, max);
  if (top.some((r) => r.repo === UNKNOWN)) return top;
  const unknown = all.find((r) => r.repo === UNKNOWN);
  return unknown ? [...all.slice(0, max - 1), unknown] : top;
}

/** The ONE test-economics read. `filters` are the Compute Usage filters (kind is forced to `test`). */
export function computeTestEconomics(db: SqliteDb, opts: { since: ComputeRange; nowMs: number; filters?: ComputeFilters }): TestEconomics {
  const { fromMs, toMs } = windowOf(opts.since, opts.nowMs);
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  const { kind: _ignored, ...filters } = opts.filters ?? {};
  const rows = applyFilters(computeRows(db, from, to), filters);
  const tests = rows.filter((r) => r.kind === "test");
  const residual = rows.filter((r) => r.kind === "compound" || r.kind === UNKNOWN);
  const testsByRepo = groupBy(tests, (r) => r.repo);
  const residualByRepo = groupBy(residual, (r) => r.repo);
  // The union: a repository with only residual (compound/unknown) commands keeps its row — it is
  // exactly where the classifier may have missed every test.
  const scopeFiltered = Boolean(filters.scope);
  const all = [...new Set([...testsByRepo.keys(), ...residualByRepo.keys()])]
    .map((repo) => repoEntry(repo, testsByRepo.get(repo) ?? [], residualByRepo.get(repo) ?? [], scopeFiltered))
    .sort(byCpu);
  const collection = computeCollection(db, opts.nowMs);

  // Tests per merged PR: the delivery linkage of app/computeAttribution.ts, PRs merged in the window
  // (restricted to the repo filter). The denominator is EVERY such PR, with or without tests.
  // Bounded first: the window's merged PRs come from one range read; the lineage index (a full read of
  // the delivery tables) is built ONLY when there is something to link — never for an empty window.
  const repoFilter = filters.repo ? (normalizeRepo(filters.repo) ?? UNKNOWN) : null;
  const merged = new Set<string>();
  for (const p of db.all<{ pr_key: string; repo: string | null }>("SELECT pr_key, repo FROM pull_requests WHERE merged_at IS NOT NULL AND merged_at >= ? AND merged_at <= ?", [from, to]))
    if (repoFilter === null || (p.repo ?? "").toLowerCase() === repoFilter) merged.add(p.pr_key);
  const prTests: ComputeRow[] = [];
  const withTests = new Set<string>();
  const linkable = tests.filter((r) => r.processKey !== null || r.rootKey !== null);
  const index = merged.size > 0 && linkable.length > 0 ? new AttributionIndex(db) : null;
  for (const r of index ? linkable : []) {
    const d = index?.resolve({ process_instance_key: r.processKey, root_process_instance_key: r.rootKey });
    if (d?.prKey && merged.has(d.prKey)) {
      prTests.push(r);
      withTests.add(d.prKey);
    }
  }
  const pr = testStats(prTests);
  const prCpu = pr.measured > 0 ? pr.cpuSeconds : null;

  const measured = tests.filter((r) => r.measurementState === "measured").length;
  const attributed = tests.filter((r) => r.repo !== UNKNOWN).length;
  const res = testStats(residual);
  const bucketMs = opts.since === "24h" ? HOUR_MS : 24 * HOUR_MS;
  return {
    since: opts.since,
    from,
    to,
    filters,
    thresholds: TEST_ECONOMICS_THRESHOLDS,
    coverage: {
      testCommands: tests.length,
      measured,
      measurementCoverage: ratio(measured, tests.length),
      attributed,
      attributionCoverage: ratio(attributed, tests.length),
      residualCommands: res.commands,
      residualCpuSeconds: res.cpuSeconds,
    },
    repos: capRepos(all),
    truncated: all.length > MAX_REPOS,
    drilldown: {
      repo: repoFilter,
      byRunner: drill(tests, (r) => `${r.command} · ${scopeOf(r.scope)}`, true),
      byStage: drill(tests, (r) => r.stage, false),
      repeats: runRepeats(tests),
      perMergedPr: {
        mergedPrs: merged.size,
        withTests: withTests.size,
        testCommands: prTests.length,
        measured: pr.measured,
        testCpuSeconds: prCpu,
        testsPerMergedPr: ratio(prTests.length, merged.size),
        cpuSecondsPerMergedPr: prCpu === null ? null : ratio(prCpu, merged.size),
      },
      trend: { bucket: bucketMs === HOUR_MS ? "hour" : "day", points: trend(tests, fromMs, toMs, bucketMs, collection) },
    },
    unavailable: UNAVAILABLE_DIMENSIONS.map((u) => ({ ...u })),
    collection,
  };
}
