// Host memory pressure, concurrent worker memory and swap history (issue #1824).
//
// Per-command peak RSS (the compute ledger) cannot say how much memory a worker host had in use AT ONCE:
// summing command peaks double counts and ignores timing, and multiplying one host reading by the worker
// count invents data. This module keeps simultaneous HOST measurements instead:
//
//   1. INGEST — a host's supervisor (jwulf/c8ctl-plugin-nano) POSTs batches of `hostMemory.v1` samples
//      (wire contract in app/contracts.ts) to `ingestHostMemorySamples`. {@link validateHostMemorySample}
//      checks each one on its own (version, UTC timestamp window, finite nonnegative numbers, the
//      normalised pressure vocabulary, no raw commands/paths/PIDs); {@link ingestHostMemorySamples}
//      binds the sample's `host` to the caller's authenticated host identity (app/hostIdentity.ts,
//      issue #1833) and to an enrolled worker host, drops duplicates per (host, sampledAt),
//      enforces the minimum spacing and batch bound, and prunes past the retention window.
//   2. READ — {@link hostMemorySummary} is the ONE read the Velocity capacity section and the
//      `getHostMemory` operation (`d8ctl … capacity host-memory`) share: per host, the latest sample,
//      freshness (live/stale/offline), the current and peak sampled concurrent worker RSS, and a bounded
//      bucketed history. A bucket without samples is a GAP (all values null) — never zero and never
//      bridged from its neighbours.
//
// Advisory only: nothing here gates admission, a flow or the engine.
import type { SqliteDb } from "@nanobpm/agentic/presence";
import type { HostMemoryHost, HostMemoryPoint, HostMemorySample, HostMemorySummary } from "../nano-generated/api-io.d.ts";
import { inOwnTransaction } from "./githubUsage.ts";

/** The one wire version this app accepts. */
export const HOST_MEMORY_VERSION = 1;
/** Raw samples are kept this long (the longest readable range). */
export const HOST_MEMORY_RETENTION_MS = 30 * 86_400_000;
/** A host samples at most this often; a denser sample is rejected (volume bound). */
export const HOST_MEMORY_MIN_SPACING_MS = 10_000;
/** At most this many samples per batch. */
export const HOST_MEMORY_MAX_BATCH = 1000;
/** A sample may be at most this far in the future (clock skew). */
export const HOST_MEMORY_MAX_SKEW_MS = 5 * 60_000;
/** The latest sample is STALE past this age, and the host OFFLINE past {@link HOST_MEMORY_OFFLINE_MS}. */
export const HOST_MEMORY_STALE_MS = 5 * 60_000;
export const HOST_MEMORY_OFFLINE_MS = 30 * 60_000;
/** A host is accepted when an enrolled worker declared it within this window. */
export const HOST_MEMORY_ENROLMENT_WINDOW_MS = 7 * 86_400_000;

/** The normalised pressure levels, mildest first. */
export const PRESSURE_LEVELS = ["normal", "warning", "critical"] as const;
export type Pressure = (typeof PRESSURE_LEVELS)[number];

export const HOST_MEMORY_RANGES = { "1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 } as const;
export type HostMemoryRange = keyof typeof HOST_MEMORY_RANGES;
/** Bucket width per range: every range reads at most ~360 buckets per host. */
const BUCKET_MS: Record<HostMemoryRange, number> = { "1h": 60_000, "24h": 5 * 60_000, "7d": 30 * 60_000, "30d": 2 * 3_600_000 };

const RANGE_KEYS: readonly HostMemoryRange[] = ["1h", "24h", "7d", "30d"];

export function parseHostMemoryRange(v: string | null | undefined): HostMemoryRange | null {
  const r = v ?? "24h";
  return RANGE_KEYS.find((k) => k === r) ?? null;
}

/** A stored/wire pressure string → the normalised level, or null when it is not one. */
export function toPressure(v: unknown): Pressure | null {
  return PRESSURE_LEVELS.find((p) => p === v) ?? null;
}

// Short identifier tokens only: no slashes (paths), spaces (commands) or lists (PIDs).
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Whether `v` is a valid host name token (the `host` grammar of `hostMemory.v1`). */
export const isHostToken = (v: unknown): v is string => typeof v === "string" && HOST_RE.test(v);
const TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const FIELDS = [
  "version",
  "host",
  "sampledAt",
  "source",
  "totalBytes",
  "availableBytes",
  "workerTreeRssBytes",
  "workerCount",
  "missingWorkerCount",
  "swapUsedBytes",
  "swapInBytesPerSec",
  "swapOutBytesPerSec",
  "pressure",
  "pressureSource",
] as const;
const INTEGER_FIELDS = ["totalBytes", "availableBytes", "workerTreeRssBytes", "workerCount", "missingWorkerCount", "swapUsedBytes"] as const;
const RATE_FIELDS = ["swapInBytesPerSec", "swapOutBytesPerSec"] as const;

/** A validated v1 sample (unsupported metrics are null). */
export interface HostMemorySampleV1 {
  version: 1;
  host: string;
  sampledAt: string;
  source: string;
  totalBytes: number | null;
  availableBytes: number | null;
  workerTreeRssBytes: number | null;
  workerCount: number | null;
  missingWorkerCount: number | null;
  swapUsedBytes: number | null;
  swapInBytesPerSec: number | null;
  swapOutBytesPerSec: number | null;
  pressure: Pressure | null;
  pressureSource: string | null;
}

type Validation = { ok: true; sample: HostMemorySampleV1 } | { ok: false; error: string };

/** Validate one wire sample against `hostMemory.v1`. Pure. Every field is required (a metric the host
 * cannot read is sent as null, never omitted or zeroed); unknown fields are rejected so raw commands,
 * paths or PID lists can never ride along. */
export function validateHostMemorySample(raw: unknown, nowMs: number): Validation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "sample must be an object" };
  const o: Record<string, unknown> = Object.fromEntries(Object.entries(raw));
  if (o.version !== HOST_MEMORY_VERSION) return { ok: false, error: `unsupported version ${JSON.stringify(o.version ?? null)} (this app accepts ${HOST_MEMORY_VERSION})` };
  for (const k of Object.keys(o)) if (!FIELDS.some((f) => f === k)) return { ok: false, error: `unknown field ${k}` };
  for (const k of FIELDS) if (!Object.hasOwn(o, k)) return { ok: false, error: `missing field ${k} (send null when unsupported)` };
  if (typeof o.host !== "string" || !HOST_RE.test(o.host)) return { ok: false, error: "host must be a host name token" };
  if (typeof o.source !== "string" || !TOKEN_RE.test(o.source)) return { ok: false, error: "source must be a lowercase token" };
  if (typeof o.sampledAt !== "string" || !ISO_UTC_RE.test(o.sampledAt)) return { ok: false, error: "sampledAt must be a UTC ISO timestamp (…Z)" };
  const t = Date.parse(o.sampledAt);
  // Date.parse rolls impossible calendar dates over (2026-02-30 → 2026-03-02); a rolled-over date would
  // land in the wrong bucket and collide with a real sample in dedupe, so require an exact round trip.
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 19) !== o.sampledAt.slice(0, 19)) {
    return { ok: false, error: "sampledAt is not a valid calendar date" };
  }
  if (t > nowMs + HOST_MEMORY_MAX_SKEW_MS) return { ok: false, error: "sampledAt is in the future" };
  if (t < nowMs - HOST_MEMORY_RETENTION_MS) return { ok: false, error: "sampledAt is older than the retention window" };
  const nums: Record<string, number | null> = {};
  for (const k of INTEGER_FIELDS) {
    const v = o[k];
    if (v === null) nums[k] = null;
    else if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) nums[k] = v;
    else return { ok: false, error: `${k} must be a nonnegative integer or null` };
  }
  for (const k of RATE_FIELDS) {
    const v = o[k];
    if (v === null) nums[k] = null;
    else if (typeof v === "number" && Number.isFinite(v) && v >= 0) nums[k] = v;
    else return { ok: false, error: `${k} must be a finite nonnegative number or null` };
  }
  if (nums.totalBytes !== null && nums.availableBytes !== null && nums.availableBytes > nums.totalBytes) {
    return { ok: false, error: "availableBytes exceeds totalBytes" };
  }
  if (nums.workerCount !== null && nums.missingWorkerCount !== null && nums.missingWorkerCount > nums.workerCount) {
    return { ok: false, error: "missingWorkerCount exceeds workerCount" };
  }
  const pressure = toPressure(o.pressure);
  if (o.pressure !== null && pressure === null) return { ok: false, error: "pressure must be normal, warning, critical or null" };
  let pressureSource: string | null = null;
  if (o.pressureSource !== null) {
    if (typeof o.pressureSource !== "string" || !TOKEN_RE.test(o.pressureSource)) return { ok: false, error: "pressureSource must be a lowercase token or null" };
    pressureSource = o.pressureSource;
  }
  if (pressure !== null && pressureSource === null) return { ok: false, error: "pressureSource is required when pressure is set" };
  return {
    ok: true,
    sample: {
      version: 1,
      host: o.host,
      sampledAt: new Date(t).toISOString(),
      source: o.source,
      totalBytes: nums.totalBytes ?? null,
      availableBytes: nums.availableBytes ?? null,
      workerTreeRssBytes: nums.workerTreeRssBytes ?? null,
      workerCount: nums.workerCount ?? null,
      missingWorkerCount: nums.missingWorkerCount ?? null,
      swapUsedBytes: nums.swapUsedBytes ?? null,
      swapInBytesPerSec: nums.swapInBytesPerSec ?? null,
      swapOutBytesPerSec: nums.swapOutBytesPerSec ?? null,
      pressure,
      pressureSource,
    },
  };
}

function hasTable(db: SqliteDb, name: string): boolean {
  return db.all<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", [name])[0]?.n === 1;
}

/** Whether `host` belongs to an enrolled worker: declared in the presence registry now, or sampled by
 * the capacity sampler within the enrolment window. A sample for any other host is refused, so a holder
 * of the ingest secret cannot invent hosts. */
export function isEnrolledHost(db: SqliteDb, host: string, nowMs: number): boolean {
  if (hasTable(db, "agentic_presence") && db.all("SELECT 1 FROM agentic_presence WHERE host = ? LIMIT 1", [host]).length > 0) return true;
  if (!hasTable(db, "capacity_host_samples")) return false;
  const since = new Date(nowMs - HOST_MEMORY_ENROLMENT_WINDOW_MS).toISOString();
  return db.all("SELECT 1 FROM capacity_host_samples WHERE host = ? AND sampled_at >= ? LIMIT 1", [host, since]).length > 0;
}

export interface HostMemoryIngestResult {
  accepted: number;
  duplicates: number;
  rejected: { index: number; error: string }[];
}

/** Ingest a batch in an owned transaction. `authenticatedHost` is the host the caller proved it is (its
 * per-host key, app/hostIdentity.ts); a sample for any other host is rejected (issue #1833).
 * `deferred: true` (nothing stored) while another unit holds a transaction — the caller answers 503 so
 * the supervisor retries. */
export function ingestHostMemorySamples(
  db: SqliteDb,
  records: readonly unknown[],
  nowMs: number,
  authenticatedHost: string,
): HostMemoryIngestResult & { deferred: boolean } {
  const r = inOwnTransaction(db, () => ingestUnsafe(db, records, nowMs, authenticatedHost));
  return r.ran ? { ...r.value, deferred: false } : { accepted: 0, duplicates: 0, rejected: [], deferred: true };
}

function ingestUnsafe(db: SqliteDb, records: readonly unknown[], nowMs: number, authenticatedHost: string): HostMemoryIngestResult {
  const out: HostMemoryIngestResult = { accepted: 0, duplicates: 0, rejected: [] };
  const enrolled = new Map<string, boolean>();
  const receivedAt = new Date(nowMs).toISOString();
  records.forEach((raw, index) => {
    const v = validateHostMemorySample(raw, nowMs);
    if (!v.ok) {
      out.rejected.push({ index, error: v.error });
      return;
    }
    const s = v.sample;
    if (s.host !== authenticatedHost) {
      out.rejected.push({ index, error: `host ${s.host} does not match the authenticated host identity` });
      return;
    }
    let known = enrolled.get(s.host);
    if (known === undefined) {
      known = isEnrolledHost(db, s.host, nowMs);
      enrolled.set(s.host, known);
    }
    if (!known) {
      out.rejected.push({ index, error: `host ${s.host} is not an enrolled worker host` });
      return;
    }
    if (db.all("SELECT 1 FROM host_memory_samples WHERE host = ? AND sampled_at = ?", [s.host, s.sampledAt]).length > 0) {
      out.duplicates++;
      return;
    }
    const t = Date.parse(s.sampledAt);
    const lo = new Date(t - HOST_MEMORY_MIN_SPACING_MS + 1).toISOString();
    const hi = new Date(t + HOST_MEMORY_MIN_SPACING_MS - 1).toISOString();
    if (db.all("SELECT 1 FROM host_memory_samples WHERE host = ? AND sampled_at BETWEEN ? AND ? LIMIT 1", [s.host, lo, hi]).length > 0) {
      out.rejected.push({ index, error: `samples for one host must be at least ${HOST_MEMORY_MIN_SPACING_MS / 1000}s apart` });
      return;
    }
    db.run(
      `INSERT INTO host_memory_samples (host, sampled_at, received_at, version, source, total_bytes, available_bytes, worker_tree_rss_bytes,
         worker_count, missing_worker_count, swap_used_bytes, swap_in_bytes_per_sec, swap_out_bytes_per_sec, pressure, pressure_source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        s.host,
        s.sampledAt,
        receivedAt,
        s.version,
        s.source,
        s.totalBytes,
        s.availableBytes,
        s.workerTreeRssBytes,
        s.workerCount,
        s.missingWorkerCount,
        s.swapUsedBytes,
        s.swapInBytesPerSec,
        s.swapOutBytesPerSec,
        s.pressure,
        s.pressureSource,
      ],
    );
    out.accepted++;
  });
  pruneHostMemory(db, nowMs);
  return out;
}

/** Retention independent of ingest (PR #1827 review): the canonical poller runs this every pass so expired
 * rows are removed even when no supervisor reports. Owned transaction; a busy DB defers to the next pass.
 * Returns rows deleted (0 when deferred or the table is absent). */
export function pruneHostMemoryOwned(db: SqliteDb, nowMs: number): number {
  if (!hasTable(db, "host_memory_samples")) return 0;
  const r = inOwnTransaction(db, () => pruneHostMemory(db, nowMs));
  return r.ran ? r.value : 0;
}

/** Retention: delete samples older than the retention window. Returns rows deleted. */
export function pruneHostMemory(db: SqliteDb, nowMs: number): number {
  const cutoff = new Date(nowMs - HOST_MEMORY_RETENTION_MS).toISOString();
  const n = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM host_memory_samples WHERE sampled_at < ?", [cutoff])[0]?.n ?? 0;
  if (n > 0) db.run("DELETE FROM host_memory_samples WHERE sampled_at < ?", [cutoff]);
  return n;
}

// ── Read ──────────────────────────────────────────────────────────────────────────────────────────

interface Row {
  host: string;
  sampled_at: string;
  source: string;
  total_bytes: number | null;
  available_bytes: number | null;
  worker_tree_rss_bytes: number | null;
  worker_count: number | null;
  missing_worker_count: number | null;
  swap_used_bytes: number | null;
  swap_in_bytes_per_sec: number | null;
  swap_out_bytes_per_sec: number | null;
  pressure: string | null;
  pressure_source: string | null;
}

function toSample(r: Row): HostMemorySample {
  return {
    version: 1,
    host: r.host,
    sampledAt: r.sampled_at,
    source: r.source,
    totalBytes: r.total_bytes,
    availableBytes: r.available_bytes,
    workerTreeRssBytes: r.worker_tree_rss_bytes,
    workerCount: r.worker_count,
    missingWorkerCount: r.missing_worker_count,
    swapUsedBytes: r.swap_used_bytes,
    swapInBytesPerSec: r.swap_in_bytes_per_sec,
    swapOutBytesPerSec: r.swap_out_bytes_per_sec,
    pressure: toPressure(r.pressure),
    pressureSource: r.pressure_source,
  };
}

function pressureRank(p: string | null): number {
  const level = toPressure(p);
  return level === null ? -1 : PRESSURE_LEVELS.indexOf(level);
}

const maxOf = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));
const minOf = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.min(a, b));

/** One SQLite-aggregated bucket of a host's samples (see bucketRows). */
export interface BucketRow {
  bucket_ms: number;
  n: number;
  rss_max: number | null;
  avail_min: number | null;
  total_max: number | null;
  swap_max: number | null;
  swap_in_max: number | null;
  swap_out_max: number | null;
  /** Index into PRESSURE_LEVELS of the worst known pressure, or null. */
  pressure_rank: number | null;
  /** Count of samples with partial worker coverage. */
  partial: number;
  /** Count of samples whose worker coverage is unknown (missingWorkerCount null). */
  unknown: number;
}

/** Aggregate a host's samples in [fromIso, toIso) into `bucketMs` buckets inside SQLite. */
export function bucketRows(db: SqliteDb, host: string, fromIso: string, toIso: string, bucketMs: number): BucketRow[] {
  const rankCase = `CASE pressure ${PRESSURE_LEVELS.map((l, i) => `WHEN '${l}' THEN ${i}`).join(" ")} ELSE NULL END`;
  return db.all<BucketRow>(
    `SELECT (CAST(ROUND((julianday(sampled_at) - 2440587.5) * 86400000) AS INTEGER) / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket_ms,
            COUNT(*) AS n, MAX(worker_tree_rss_bytes) AS rss_max, MIN(available_bytes) AS avail_min, MAX(total_bytes) AS total_max,
            MAX(swap_used_bytes) AS swap_max, MAX(swap_in_bytes_per_sec) AS swap_in_max, MAX(swap_out_bytes_per_sec) AS swap_out_max,
            MAX(${rankCase}) AS pressure_rank,
            SUM(CASE WHEN missing_worker_count > 0 OR worker_tree_rss_bytes IS NULL THEN 1 ELSE 0 END) AS partial,
            SUM(CASE WHEN missing_worker_count IS NULL THEN 1 ELSE 0 END) AS unknown
     FROM host_memory_samples WHERE host = ? AND sampled_at >= ? AND sampled_at < ? GROUP BY bucket_ms ORDER BY bucket_ms`,
    [bucketMs, bucketMs, host, fromIso, toIso],
  );
}

/** Freshness of a host's latest sample. */
export function hostFreshness(latestAt: string | null, nowMs: number): "live" | "stale" | "offline" {
  if (latestAt === null) return "offline";
  const age = nowMs - Date.parse(latestAt);
  return age <= HOST_MEMORY_STALE_MS ? "live" : age <= HOST_MEMORY_OFFLINE_MS ? "stale" : "offline";
}

/** Fold one host's samples (ascending) into fixed buckets over [fromMs, nowMs). Each bucket reports
 * only what was sampled inside it: worst-case values (max worker RSS, min available, max swap, worst
 * pressure). A bucket without samples is a gap — every value null, `samples: 0`. Pure. */
export function bucketHostMemory(rows: readonly BucketRow[], fromMs: number, nowMs: number, bucketMs: number): HostMemoryPoint[] {
  const start = Math.floor(fromMs / bucketMs) * bucketMs;
  const points: HostMemoryPoint[] = [];
  for (let t = start; t < nowMs; t += bucketMs) {
    points.push({
      t: new Date(t).toISOString(),
      samples: 0,
      workerTreeRssBytesMax: null,
      availableBytesMin: null,
      totalBytes: null,
      swapUsedBytesMax: null,
      swapInBytesPerSecMax: null,
      swapOutBytesPerSecMax: null,
      pressure: null,
      partial: false,
      coverageUnknown: false,
    });
  }
  for (const r of rows) {
    const i = Math.floor((r.bucket_ms - start) / bucketMs);
    const p = points[i];
    if (!p || r.n <= 0) continue;
    p.samples += r.n;
    p.workerTreeRssBytesMax = maxOf(p.workerTreeRssBytesMax, r.rss_max);
    p.availableBytesMin = minOf(p.availableBytesMin, r.avail_min);
    p.totalBytes = maxOf(p.totalBytes, r.total_max);
    p.swapUsedBytesMax = maxOf(p.swapUsedBytesMax, r.swap_max);
    p.swapInBytesPerSecMax = maxOf(p.swapInBytesPerSecMax, r.swap_in_max);
    p.swapOutBytesPerSecMax = maxOf(p.swapOutBytesPerSecMax, r.swap_out_max);
    const level = PRESSURE_LEVELS[r.pressure_rank ?? -1] ?? null;
    if (pressureRank(level) > pressureRank(p.pressure)) p.pressure = level;
    if (r.partial > 0) p.partial = true;
    if (r.unknown > 0) p.coverageUnknown = true;
  }
  return points;
}

/** The ONE host-memory read (Velocity capacity section + `getHostMemory`). */
export function hostMemorySummary(db: SqliteDb, opts: { since: HostMemoryRange; nowMs: number; host?: string | null }): HostMemorySummary {
  const rangeMs = HOST_MEMORY_RANGES[opts.since];
  const bucketMs = BUCKET_MS[opts.since];
  const fromMs = opts.nowMs - rangeMs;
  // Filter on the exact cutoff; bucket alignment is only for chart labels (bucketHostMemory).
  const fromIso = new Date(fromMs).toISOString();
  const nowIso = new Date(opts.nowMs).toISOString();
  const allHosts = db.all<{ host: string }>("SELECT DISTINCT host FROM host_memory_samples ORDER BY host").map((r) => r.host);
  const hosts = opts.host ? allHosts.filter((h) => h === opts.host) : allHosts;
  const out: HostMemoryHost[] = hosts.map((host) => {
    const latestRow = db.all<Row>("SELECT * FROM host_memory_samples WHERE host = ? ORDER BY sampled_at DESC LIMIT 1", [host])[0] ?? null;
    // History/peak are bounded by `nowMs` (accepted samples may be up to the skew allowance ahead) and
    // aggregated in SQLite, so request-side allocation scales with buckets, not raw samples (PR #1827 review).
    const series = bucketHostMemory(bucketRows(db, host, fromIso, nowIso, bucketMs), fromMs, opts.nowMs, bucketMs);
    const peak =
      db.all<{ worker_tree_rss_bytes: number; sampled_at: string }>(
        `SELECT worker_tree_rss_bytes, sampled_at FROM host_memory_samples
         WHERE host = ? AND sampled_at >= ? AND sampled_at < ? AND worker_tree_rss_bytes IS NOT NULL
         ORDER BY worker_tree_rss_bytes DESC, sampled_at ASC LIMIT 1`,
        [host, fromIso, nowIso],
      )[0] ?? null;
    const partialCoverage = series.some((p) => p.partial);
    // Unknown coverage is reported distinctly — never rendered as complete (PR #1827 review).
    const unknownCoverage = series.some((p) => p.coverageUnknown);
    const latestAt = latestRow?.sampled_at ?? null;
    return {
      host,
      status: hostFreshness(latestAt, opts.nowMs),
      latestAgeS: latestAt === null ? null : Math.max(0, Math.floor((opts.nowMs - Date.parse(latestAt)) / 1000)),
      latest: latestRow ? toSample(latestRow) : null,
      currentWorkerTreeRssBytes: latestRow?.worker_tree_rss_bytes ?? null,
      peakWorkerTreeRssBytes: peak?.worker_tree_rss_bytes ?? null,
      peakAt: peak?.sampled_at ?? null,
      partialCoverage,
      unknownCoverage,
      sampledBuckets: series.filter((p) => p.samples > 0).length,
      missingBuckets: series.filter((p) => p.samples === 0).length,
      series,
    };
  });
  return {
    since: opts.since,
    generatedAt: new Date(opts.nowMs).toISOString(),
    bucketSeconds: bucketMs / 1000,
    staleAfterSeconds: HOST_MEMORY_STALE_MS / 1000,
    offlineAfterSeconds: HOST_MEMORY_OFFLINE_MS / 1000,
    retentionDays: HOST_MEMORY_RETENTION_MS / 86_400_000,
    rssIsEstimate: true,
    hosts: out,
  };
}
