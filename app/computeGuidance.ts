// Repository command cost profiles for advisory guidance (issue #1561, part of #1551).
//
// Derives bounded, versioned cost profiles from the ONE canonical compute read (`computeRows` /
// `computeCollection`, app/computeUsage.ts) — never the engine, never transcripts. The read is
// served by `getComputeGuidance` (`d8ctl … compute guidance --repo=owner/repo`). It does NOT inject
// anything into an agent prompt: activation-time guidance is a separate default-off experiment.
//
// Output hygiene: every label is an allowlisted classifier enum (app/commandClassifier.ts), every
// figure a number, and every sentence a fixed template filled with those only. A projection value
// outside the enums is counted as `unclassified`, never echoed.
//
// Thresholds (documented in docs/compute-usage.md § Guidance):
//   - window: the last 30 days;
//   - a compared group needs >= 20 MEASURED commands and >= 80% measurement coverage;
//   - a difference is material when the broader scope's median CPU is >= 2x the narrower scope's AND
//     at least 5 CPU seconds more;
//   - the collection must be complete (not partial/truncated/erroring) and its lag under 6 hours.
// Anything short of that is suppressed with a reason: stale, partial, sparse, low-coverage or
// incomparable. Platform and toolchain are not recorded by the projection, so profiles are NOT
// stratified by them (declared in `stratification`) — mixed cohorts are reported, not split.
//
// Price is never read as equivalence: a cheaper scope is not shown to verify the same thing, to have
// the same cache state, or to be correct. Every comparison carries that caveat verbatim.

import type { SqliteDb } from "@nanobpm/urban";
import { COMMAND_FAMILIES, COMMAND_KINDS, COMMAND_SCOPES } from "./commandClassifier.ts";
import { type ComputeCollection, type ComputeRow, computeCollection, computeRows, percentile } from "./computeUsage.ts";

export const GUIDANCE_VERSION = "compute-guidance.v1";

export const GUIDANCE_THRESHOLDS = {
  windowDays: 30,
  minMeasuredPerGroup: 20,
  minCoverage: 0.8,
  materialRatio: 2,
  materialCpuSeconds: 5,
  maxLagMs: 6 * 3_600_000,
} as const;

/** Families/kinds that name a concrete command category (compound/other/unknown are not comparable). */
const KNOWN_FAMILIES: readonly string[] = COMMAND_FAMILIES.filter((f) => f !== "compound" && f !== "other" && f !== "unknown");
const KNOWN_KINDS: readonly string[] = COMMAND_KINDS.filter((k) => k !== "compound" && k !== "other" && k !== "unknown");
const KNOWN_SCOPES: readonly string[] = COMMAND_SCOPES.filter((s) => s !== "unknown");
/** Ordered narrow → broad; each comparison pits a narrower scope against a broader one. */
const SCOPE_PAIRS: readonly (readonly [string, string])[] = [
  ["targeted", "package"],
  ["targeted", "workspace"],
  ["package", "workspace"],
];

export type SuppressionReason = "stale" | "partial" | "sparse" | "low-coverage" | "incomparable";

export type GuidanceProfile = {
  family: string;
  kind: string;
  scope: string;
  commands: number;
  measured: number;
  coverage: number | null;
  medianCpuSeconds: number | null;
  p95RssBytes: number | null;
  /** Null when the group meets the sample and coverage thresholds; otherwise why it can't be compared. */
  insufficient: "sparse" | "low-coverage" | null;
}

export type GuidanceComparison = {
  family: string;
  kind: string;
  narrowerScope: string;
  broaderScope: string;
  narrowerMedianCpuSeconds: number | null;
  broaderMedianCpuSeconds: number | null;
  narrowerMeasured: number;
  broaderMeasured: number;
  ratio: number | null;
  outcome: "material" | "not-material" | "suppressed";
  suppressed: SuppressionReason | null;
  /** A fixed template filled with enums and numbers only; null unless `outcome` is material. */
  statement: string | null;
}

export type ComputeGuidance = {
  version: string;
  repo: string;
  window: { days: number; from: string; to: string };
  thresholds: typeof GUIDANCE_THRESHOLDS;
  stratification: { platform: "not-recorded"; toolchain: "not-recorded" };
  /** Commands in the window for this repo, and those outside the known categories. */
  commands: number;
  unclassified: number;
  /** Whole-read suppression (stale or partial collection) — every comparison then carries it. */
  suppressed: "stale" | "partial" | null;
  caveat: string;
  profiles: GuidanceProfile[];
  comparisons: GuidanceComparison[];
  collection: ComputeCollection;
}

export const GUIDANCE_CAVEAT =
  "Cost alone does not show that two scopes verify the same thing, share cache state, or are correct. Every required acceptance check still applies.";

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** `owner/repo` with GitHub-safe characters only, bounded. Anything else is rejected (null). */
export function parseGuidanceRepo(raw: string | null | undefined): string | null {
  const v = (raw ?? "").trim();
  if (v.length === 0 || v.length > 200) return null;
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/.test(v) && !v.includes("..") ? v : null;
}

/** True median: averages the two middle values for an even-sized sample. */
export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Repository names are case-insensitive on GitHub: compare them case-folded. */
export function sameRepo(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** A profile plus its UNROUNDED median, which every threshold decision must use (review r4991035045). */
type ProfileWithRaw = { profile: GuidanceProfile; rawMedianCpuSeconds: number | null };

function profileOf(family: string, kind: string, scope: string, rows: readonly ComputeRow[]): ProfileWithRaw {
  const cpu: number[] = [];
  const rss: number[] = [];
  for (const r of rows) {
    if (r.measurementState !== "measured") continue;
    if (r.cpuUs !== null) cpu.push(r.cpuUs);
    if (r.maxRssBytes !== null) rss.push(r.maxRssBytes);
  }
  const measured = cpu.length;
  const coverage = rows.length === 0 ? null : r6(measured / rows.length);
  const median = medianOf(cpu);
  const t = GUIDANCE_THRESHOLDS;
  const insufficient = measured < t.minMeasuredPerGroup ? "sparse" : (coverage ?? 0) < t.minCoverage ? "low-coverage" : null;
  const profile: GuidanceProfile = {
    family,
    kind,
    scope,
    commands: rows.length,
    measured,
    coverage,
    medianCpuSeconds: median === null ? null : r6(median / 1e6),
    p95RssBytes: percentile(rss, 95),
    insufficient,
  };
  return { profile, rawMedianCpuSeconds: median === null ? null : median / 1e6 };
}

function fmt(n: number): string {
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : "0";
}

function statementOf(c: GuidanceComparison): string {
  return (
    `In this repository, ${c.family} ${c.kind} commands at ${c.narrowerScope} scope had a median CPU of ` +
    `${fmt(c.narrowerMedianCpuSeconds ?? 0)}s over ${c.narrowerMeasured} measured runs, versus ` +
    `${fmt(c.broaderMedianCpuSeconds ?? 0)}s at ${c.broaderScope} scope over ${c.broaderMeasured} measured runs. ${GUIDANCE_CAVEAT}`
  );
}

/** Pure derivation over already-read rows (all repos' filtering is the caller's job). */
export function deriveGuidance(
  rows: readonly ComputeRow[],
  collection: ComputeCollection,
  opts: { repo: string; from: string; to: string },
): ComputeGuidance {
  const t = GUIDANCE_THRESHOLDS;
  const groups = new Map<string, ComputeRow[]>();
  let unclassified = 0;
  for (const r of rows) {
    if (!KNOWN_FAMILIES.includes(r.command) || !KNOWN_KINDS.includes(r.kind) || !KNOWN_SCOPES.includes(r.scope)) {
      unclassified++;
      continue;
    }
    const k = `${r.command}\u0000${r.kind}\u0000${r.scope}`;
    const list = groups.get(k) ?? [];
    list.push(r);
    groups.set(k, list);
  }
  // Iterate the enums (never map keys) so output order and labels derive from the allowlist.
  const profiles: GuidanceProfile[] = [];
  const byKey = new Map<string, ProfileWithRaw>();
  for (const f of KNOWN_FAMILIES)
    for (const k of KNOWN_KINDS)
      for (const s of KNOWN_SCOPES) {
        const g = groups.get(`${f}\u0000${k}\u0000${s}`);
        if (!g) continue;
        const p = profileOf(f, k, s, g);
        profiles.push(p.profile);
        byKey.set(`${f}\u0000${k}\u0000${s}`, p);
      }

  const lagStale = collection.neverRan || collection.lagMs === null || collection.lagMs > t.maxLagMs;
  const suppressed: ComputeGuidance["suppressed"] = lagStale ? "stale" : collection.complete ? null : "partial";

  const comparisons: GuidanceComparison[] = [];
  for (const f of KNOWN_FAMILIES)
    for (const k of KNOWN_KINDS)
      for (const [narrow, broad] of SCOPE_PAIRS) {
        const nw = byKey.get(`${f}\u0000${k}\u0000${narrow}`);
        const bw = byKey.get(`${f}\u0000${k}\u0000${broad}`);
        const n = nw?.profile;
        const b = bw?.profile;
        if (!n && !b) continue;
        const base: GuidanceComparison = {
          family: f,
          kind: k,
          narrowerScope: narrow,
          broaderScope: broad,
          narrowerMedianCpuSeconds: n?.medianCpuSeconds ?? null,
          broaderMedianCpuSeconds: b?.medianCpuSeconds ?? null,
          narrowerMeasured: n?.measured ?? 0,
          broaderMeasured: b?.measured ?? 0,
          ratio: null,
          outcome: "suppressed",
          suppressed: null,
          statement: null,
        };
        if (!n || !b) {
          comparisons.push({ ...base, suppressed: "incomparable" });
          continue;
        }
        const insufficient = n.insufficient ?? b.insufficient;
        // Thresholds and ratio evaluate the UNROUNDED medians; only the display fields are rounded.
        const nm = nw?.rawMedianCpuSeconds ?? null;
        const bm = bw?.rawMedianCpuSeconds ?? null;
        const ratio = nm !== null && bm !== null && nm > 0 ? r6(bm / nm) : null;
        if (suppressed) {
          comparisons.push({ ...base, ratio, suppressed });
          continue;
        }
        if (insufficient) {
          comparisons.push({ ...base, ratio, suppressed: insufficient });
          continue;
        }
        if (nm === null || bm === null) {
          comparisons.push({ ...base, suppressed: "incomparable" });
          continue;
        }
        // A zero narrow median with a broad one past the absolute floor is material (ratio undefined).
        const material = bm - nm >= t.materialCpuSeconds && (nm === 0 || bm / nm >= t.materialRatio);
        const c: GuidanceComparison = { ...base, ratio, outcome: material ? "material" : "not-material" };
        if (material) c.statement = statementOf(c);
        comparisons.push(c);
      }

  return {
    version: GUIDANCE_VERSION,
    repo: opts.repo,
    window: { days: t.windowDays, from: opts.from, to: opts.to },
    thresholds: GUIDANCE_THRESHOLDS,
    stratification: { platform: "not-recorded", toolchain: "not-recorded" },
    commands: rows.length,
    unclassified,
    suppressed,
    caveat: GUIDANCE_CAVEAT,
    profiles,
    comparisons,
    collection,
  };
}

/** The canonical guidance read for one repository over the last 30 days. */
export function computeGuidance(db: SqliteDb, opts: { repo: string; nowMs: number }): ComputeGuidance {
  const to = new Date(opts.nowMs).toISOString();
  const from = new Date(opts.nowMs - GUIDANCE_THRESHOLDS.windowDays * 24 * 3_600_000).toISOString();
  const rows = computeRows(db, from, to).filter((r) => sameRepo(r.repo, opts.repo));
  return deriveGuidance(rows, computeCollection(db, opts.nowMs), { repo: opts.repo, from, to });
}
