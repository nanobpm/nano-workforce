import { isResolvableRepo } from "./repoEnvelope.ts";
// Repository command cost profiles (issue #1561, part of #1551): bounded, versioned profiles derived
// from the ONE canonical compute read (app/computeUsage.ts `computeRows`/`computeCollection`), exposed
// by `getComputeGuidance` / `d8ctl … compute guidance --repo owner/name`.
//
// This is a READ only. It is never injected into an agent prompt: advisory guidance is a separate,
// default-off experiment (#1551), and nothing here changes admission, toolchains, required checks or
// merge criteria.
//
// Rules:
// - Recent observations only (PROFILE_WINDOW_DAYS). Profiles group MEASURED foreground Bash commands
//   by known command category (family + kind) and scope.
// - A group is comparable only with at least MIN_MEASURED measured commands and MIN_COVERAGE
//   measurement coverage. A comparison is offered only between two comparable scopes of the same
//   category whose median CPU differs materially (MIN_RATIO and MIN_DELTA_CPU_SECONDS).
// - Stale, partial (incomplete collection), sparse or incomparable data is SUPPRESSED, with a fixed
//   reason code — never a guess.
// - Price never implies equivalence: a cheaper scope may verify less. Every comparison carries the
//   fixed caveat and nothing here infers verification scope, cache state or correctness.
// - Output is only allowlisted labels (the classifier enums), numbers and fixed templates. A stored
//   label outside the allowlist is counted as untrusted and dropped — it never reaches the output.
// - Not stratified by platform or toolchain: the projection has no reliable source for either, so
//   mixed cohorts are reported as-is (`stratified: false`) rather than split on guesses.

import type { SqliteDb } from "@nanobpm/urban";
import type { ComputeGuidance, ComputeGuidanceComparison, ComputeGuidanceGroup } from "../nano-generated/api-io.d.ts";
import { COMMAND_FAMILIES, COMMAND_KINDS, COMMAND_SCOPES } from "./commandClassifier.ts";
import { type ComputeCollection, type ComputeRow, computeCollection, computeRows, percentile } from "./computeUsage.ts";

export const PROFILE_VERSION = 1;
export const PROFILE_WINDOW_DAYS = 30;
/** Minimum measured commands per compared group. */
export const MIN_MEASURED = 20;
/** Minimum measurement coverage (measured / commands) per compared group. */
export const MIN_COVERAGE = 0.8;
/** Costlier median CPU must be at least this multiple of the cheaper one. */
export const MIN_RATIO = 2;
/** …and at least this many CPU seconds more per command. */
export const MIN_DELTA_CPU_SECONDS = 1;
/** The newest observation must be at most this old, and collection lag at most this. */
export const MAX_STALENESS_MS = 7 * 24 * 3_600_000;
export const MAX_LAG_MS = 24 * 3_600_000;
/** Hard bound on groups and comparisons in one profile. */
export const MAX_GROUPS = 64;
export const MAX_COMPARISONS = 32;

export const GUIDANCE_CAVEAT =
  "Observed cost only. A cheaper scope may verify less; it is not equivalent verification, and cost says nothing about cache state or correctness. Run the scope the change requires.";

export type SuppressedReason = "collection-never-ran" | "collection-incomplete" | "collection-lagging" | "stale" | "no-observations" | "sparse" | "incomparable";
export type GroupReason = "ok" | "sparse" | "low-coverage";

export type ProfileGroup = ComputeGuidanceGroup;
export type ProfileComparison = ComputeGuidanceComparison;
export type { ComputeGuidance };

/** The repository parameter (`owner/name`); null when absent or not a plain repository slug. Derived
 * from the ONE canonical allowlist (`isResolvableRepo`) so a repo the run accepts is never a 400 here;
 * only whole `.`/`..` path segments are additionally rejected (consecutive dots inside a name are valid). */
export function parseGuidanceRepo(raw: string | null | undefined): string | null {
  const v = (raw ?? "").trim();
  if (v.length > 201 || !isResolvableRepo(v)) return null;
  return v.split("/").some((seg) => seg === "." || seg === "..") ? null : v;
}

/** Repository identities are case-insensitive on GitHub: `Acme/App` and `acme/app` are one repo. */
export function sameRepo(a: string | null | undefined, b: string | null | undefined): boolean {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

const FAMILIES: ReadonlySet<string> = new Set(COMMAND_FAMILIES);
const KINDS: ReadonlySet<string> = new Set(COMMAND_KINDS);
const SCOPES: ReadonlySet<string> = new Set(COMMAND_SCOPES);
/** Labels that are allowlisted but not a KNOWN category/scope — kept out of profiles. */
const NOT_KNOWN: ReadonlySet<string> = new Set(["unknown", "other", "compound"]);

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Twice the median of integer CPU µs: an exact integer in half-microsecond units (no rounding). */
function medianHalfUs(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = values.map((v) => Math.round(v)).sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? 2 * (s[mid] ?? 0) : (s[mid - 1] ?? 0) + (s[mid] ?? 0);
}

function groupOf(family: string, kind: string, scope: string, rows: readonly ComputeRow[]): { group: ProfileGroup; medHalfUs: number | null } {
  const measured = rows.filter((r) => r.measurementState === "measured" && r.cpuUs !== null);
  const coverage = rows.length === 0 ? null : r6(measured.length / rows.length);
  const medHalfUs = medianHalfUs(measured.map((r) => r.cpuUs ?? 0));
  const med = medHalfUs === null ? null : medHalfUs / 2;
  const rss = measured.flatMap((r) => (r.maxRssBytes === null ? [] : [r.maxRssBytes]));
  // Eligibility uses the UNROUNDED ratio; `coverage` is rounded for display only (r6 could lift
  // 0.7999995 to 0.8 and admit a below-threshold group).
  const reason: GroupReason = measured.length < MIN_MEASURED ? "sparse" : measured.length < MIN_COVERAGE * rows.length ? "low-coverage" : "ok";
  const group: ProfileGroup = {
    family,
    kind,
    scope,
    commands: rows.length,
    measured: measured.length,
    coverage,
    medianCpuSeconds: med === null ? null : r6(med / 1e6),
    p95RssBytes: percentile(rss, 95),
    comparable: reason === "ok",
    reason,
  };
  return { group, medHalfUs };
}

function fmt(n: number): string {
  return n.toFixed(n < 10 ? 2 : 1);
}

/** Pure derivation over already-read rows (the repo's rows in the window) and collection health. */
export function deriveComputeGuidance(input: { repo: string; rows: readonly ComputeRow[]; collection: ComputeCollection; from: string; to: string; nowMs: number }): ComputeGuidance {
  let untrusted = 0;
  let newestMs: number | null = null;
  const buckets = new Map<string, { family: string; kind: string; scope: string; rows: ComputeRow[]; newestMs: number | null }>();
  for (const r of input.rows) {
    if (!FAMILIES.has(r.command) || !KINDS.has(r.kind) || !SCOPES.has(r.scope)) {
      untrusted++;
      continue;
    }
    const t = Date.parse(r.producedAt);
    if (Number.isFinite(t) && (newestMs === null || t > newestMs)) newestMs = t;
    if (NOT_KNOWN.has(r.command) || NOT_KNOWN.has(r.kind) || NOT_KNOWN.has(r.scope)) continue;
    const key = `${r.command}\u0000${r.kind}\u0000${r.scope}`;
    const b = buckets.get(key) ?? { family: r.command, kind: r.kind, scope: r.scope, rows: [], newestMs: null };
    b.rows.push(r);
    if (r.measurementState === "measured" && r.cpuUs !== null && Number.isFinite(t) && (b.newestMs === null || t > b.newestMs)) b.newestMs = t;
    buckets.set(key, b);
  }
  // Eligibility, comparisons and suppression derive from ALL buckets; only the serialized group list
  // is bounded afterwards (retaining every group an emitted comparison references).
  const gkey = (g: { family: string; kind: string; scope: string }) => `${g.family}\u0000${g.kind}\u0000${g.scope}`;
  const derived = [...buckets.values()]
    .map((b) => groupOf(b.family, b.kind, b.scope, b.rows))
    .sort((a, b) => a.group.family.localeCompare(b.group.family) || a.group.kind.localeCompare(b.group.kind) || a.group.scope.localeCompare(b.group.scope));

  const comparisons: ProfileComparison[] = [];
  // Freshness is per compared group: a recent row in an unrelated or excluded group must never revive
  // a comparison between two groups whose own measured observations are stale.
  const freshKeys = new Set<string>();
  for (const [key, b] of buckets) if (b.newestMs !== null && input.nowMs - b.newestMs <= MAX_STALENESS_MS) freshKeys.add(key);
  const comparableAll = derived.filter((d) => d.group.comparable && d.medHalfUs !== null);
  const comparable = comparableAll.filter((d) => freshKeys.has(gkey(d.group)));
  // Thresholds are checked on exact integer half-microsecond medians — never on rounded or
  // floating-point-subtracted seconds, which misclassify boundary cases.
  const minDeltaHalfUs = MIN_DELTA_CPU_SECONDS * 2_000_000;
  for (let i = 0; i < comparable.length; i++) {
    for (let j = 0; j < comparable.length; j++) {
      const da = comparable[i];
      const db = comparable[j];
      if (!da || !db || i === j) continue;
      const a = da.group;
      const b = db.group;
      if (a.family !== b.family || a.kind !== b.kind) continue;
      const cheapH = da.medHalfUs ?? 0;
      const dearH = db.medHalfUs ?? 0;
      if (dearH - cheapH < minDeltaHalfUs) continue;
      if (cheapH > 0 && dearH < MIN_RATIO * cheapH) continue;
      const cheap = a.medianCpuSeconds ?? 0;
      const dear = b.medianCpuSeconds ?? 0;
      const ratio = cheapH <= 0 ? null : dearH / cheapH;
      const shownRatio = ratio === null ? null : Math.round(ratio * 10) / 10;
      comparisons.push({
        family: a.family,
        kind: a.kind,
        cheaperScope: a.scope,
        costlierScope: b.scope,
        cheaperMedianCpuSeconds: cheap,
        costlierMedianCpuSeconds: dear,
        ratio: shownRatio,
        text: `${a.family} ${a.kind}: ${b.scope} scope median ${fmt(dear)} CPU s per command vs ${a.scope} scope ${fmt(cheap)} CPU s${shownRatio === null ? "" : ` (${shownRatio}x)`}.`,
      });
    }
  }
  comparisons.sort((x, y) => y.costlierMedianCpuSeconds - y.cheaperMedianCpuSeconds - (x.costlierMedianCpuSeconds - x.cheaperMedianCpuSeconds));
  const shownComparisons = comparisons.slice(0, MAX_COMPARISONS);
  const referenced = new Set<string>();
  for (const cmp of shownComparisons) {
    referenced.add(gkey({ family: cmp.family, kind: cmp.kind, scope: cmp.cheaperScope }));
    referenced.add(gkey({ family: cmp.family, kind: cmp.kind, scope: cmp.costlierScope }));
  }
  const kept = new Set<string>(referenced);
  for (const d of derived) {
    if (kept.size >= MAX_GROUPS) break;
    kept.add(gkey(d.group));
  }
  const groups = derived.map((d) => d.group).filter((g) => kept.has(gkey(g)));

  const c = input.collection;
  const suppressed: SuppressedReason | null = c.neverRan
    ? "collection-never-ran"
    : !c.complete
      ? "collection-incomplete"
      : c.lagMs === null || c.lagMs > MAX_LAG_MS
        ? "collection-lagging"
        : newestMs === null
          ? "no-observations"
          : input.nowMs - newestMs > MAX_STALENESS_MS || (comparableAll.length > 0 && comparable.length === 0)
            ? "stale"
            : comparable.length === 0
              ? "sparse"
              : comparisons.length === 0
                ? "incomparable"
                : null;

  return {
    version: PROFILE_VERSION,
    repo: input.repo,
    window: { days: PROFILE_WINDOW_DAYS, from: input.from, to: input.to },
    thresholds: { minMeasured: MIN_MEASURED, minCoverage: MIN_COVERAGE, minRatio: MIN_RATIO, minDeltaCpuSeconds: MIN_DELTA_CPU_SECONDS, maxStalenessMs: MAX_STALENESS_MS, maxLagMs: MAX_LAG_MS },
    stratified: false,
    observations: input.rows.length - untrusted,
    untrusted,
    newestAt: newestMs === null ? null : new Date(newestMs).toISOString(),
    suppressed,
    groups,
    // Suppressed guidance carries no comparison at all — the profile numbers stay for inspection.
    comparisons: suppressed === null ? shownComparisons : [],
    caveat: GUIDANCE_CAVEAT,
    collection: c,
  };
}

/** The repository's profile over the last PROFILE_WINDOW_DAYS, read through the canonical compute read. */
export function computeGuidance(db: SqliteDb, opts: { repo: string; nowMs: number }): ComputeGuidance {
  const from = new Date(opts.nowMs - PROFILE_WINDOW_DAYS * 24 * 3_600_000).toISOString();
  const to = new Date(opts.nowMs).toISOString();
  const rows = computeRows(db, from, to).filter((r) => sameRepo(r.repo, opts.repo));
  return deriveComputeGuidance({ repo: opts.repo, rows, collection: computeCollection(db, opts.nowMs), from, to, nowMs: opts.nowMs });
}
