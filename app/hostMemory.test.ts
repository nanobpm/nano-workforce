// Tests for host memory telemetry (issue #1824): validation, identity binding, duplicates, spacing,
// retention, freshness, gap-preserving buckets and the producer fixture's conformance.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { hostMemoryDb, ingestPerHost } from "../test/hostMemoryDb.ts";
import {
  bucketHostMemory,
  bucketRows,
  HOST_MEMORY_RETENTION_MS,
  hostFreshness,
  hostMemorySummary,
  ingestHostMemorySamples,
  parseHostMemoryRange,
  pruneHostMemory,
  pruneHostMemoryOwned,
  validateHostMemorySample,
} from "./hostMemory.ts";

const NOW = Date.parse("2026-12-21T08:00:00.000Z");

function sample(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    host: "worker-1",
    sampledAt: "2026-12-21T07:59:00.000Z",
    source: "c8ctl-plugin-nano",
    totalBytes: 16_000,
    availableBytes: 4_000,
    workerTreeRssBytes: 6_000,
    workerCount: 3,
    missingWorkerCount: 0,
    swapUsedBytes: 100,
    swapInBytesPerSec: 0,
    swapOutBytesPerSec: 12.5,
    pressure: "warning",
    pressureSource: "linux-psi",
    ...over,
  };
}

const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();

test("a valid v1 sample is accepted and its timestamp normalised", () => {
  const v = validateHostMemorySample(sample({ sampledAt: "2026-12-21T07:59:00Z" }), NOW);
  assert(v.ok);
  assertEquals(v.sample.sampledAt, "2026-12-21T07:59:00.000Z");
});

test("malformed samples are rejected with a reason", () => {
  const bad: [Record<string, unknown>, RegExp][] = [
    [sample({ version: 2 }), /unsupported version/],
    [sample({ pids: [1, 2] }), /unknown field pids/],
    [sample({ command: "node worker.js" }), /unknown field command/],
    [Object.fromEntries(Object.entries(sample()).filter(([k]) => k !== "swapUsedBytes")), /missing field swapUsedBytes/],
    [sample({ host: "/var/run/host" }), /host/],
    [sample({ sampledAt: "2026-12-21T07:59:00+01:00" }), /UTC ISO/],
    [sample({ sampledAt: at(-10) }), /future/],
    [sample({ sampledAt: new Date(NOW - HOST_MEMORY_RETENTION_MS - 1000).toISOString() }), /retention/],
    [sample({ totalBytes: -1 }), /totalBytes/],
    [sample({ workerTreeRssBytes: 1.5 }), /workerTreeRssBytes/],
    [sample({ swapInBytesPerSec: Number.POSITIVE_INFINITY }), /swapInBytesPerSec/],
    [sample({ swapOutBytesPerSec: "3" }), /swapOutBytesPerSec/],
    [sample({ availableBytes: 20_000 }), /exceeds totalBytes/],
    [sample({ missingWorkerCount: 4 }), /exceeds workerCount/],
    [sample({ pressure: "high" }), /pressure must be/],
    [sample({ pressureSource: null }), /pressureSource is required/],
    [sample({ source: "Some Tool" }), /source/],
  ];
  for (const [raw, re] of bad) {
    const v = validateHostMemorySample(raw, NOW);
    assert(!v.ok, `expected rejection for ${JSON.stringify(raw)}`);
    assert(re.test(v.error), `${v.error} !~ ${re}`);
  }
  assert(!validateHostMemorySample(null, NOW).ok);
  assert(!validateHostMemorySample([], NOW).ok);
});

test("unsupported metrics are null, not zero", () => {
  const v = validateHostMemorySample(sample({ swapInBytesPerSec: null, pressure: null, pressureSource: null, workerTreeRssBytes: null }), NOW);
  assert(v.ok);
  assertEquals(v.sample.swapInBytesPerSec, null);
  assertEquals(v.sample.pressure, null);
});

test("ingest binds samples to enrolled worker hosts", () => {
  const db = hostMemoryDb(["worker-1"]);
  assertEquals(ingestHostMemorySamples(db, [sample()], NOW, "worker-1").accepted, 1);
  // Even authenticated as itself, an unenrolled host is refused.
  const r = ingestHostMemorySamples(db, [sample({ host: "intruder" })], NOW, "intruder");
  assertEquals(r.accepted, 0);
  assertEquals(r.rejected.length, 1);
  assertEquals(r.rejected[0]?.index, 0);
  assert(/not an enrolled worker host/.test(r.rejected[0]?.error ?? ""));
});

test("ingest rejects a sample whose host is not the authenticated host (spoofing, issue #1833)", () => {
  const db = hostMemoryDb(["worker-1", "worker-2"]);
  // worker-2 is enrolled, but the caller authenticated as worker-1, so it cannot report for worker-2.
  const r = ingestHostMemorySamples(db, [sample({ host: "worker-2" }), sample()], NOW, "worker-1");
  assertEquals(r.accepted, 1);
  assertEquals(r.rejected.map((x) => x.index), [0]);
  assert(/does not match the authenticated host identity/.test(r.rejected[0]?.error ?? ""));
  assertEquals(db.all<{ host: string }>("SELECT host FROM host_memory_samples").map((x) => x.host), ["worker-1"]);
});

test("a host recently seen by the capacity sampler counts as enrolled", () => {
  const db = hostMemoryDb([]);
  db.run("INSERT INTO capacity_host_samples (host, sampled_at, slots, idle_slots) VALUES ('worker-2', ?, 1, 1)", [at(60)]);
  assertEquals(ingestPerHost(db, [sample({ host: "worker-2" })], NOW).accepted, 1);
});

test("duplicates per host/timestamp are ignored, and denser samples rejected", () => {
  const db = hostMemoryDb();
  assertEquals(ingestPerHost(db, [sample()], NOW).accepted, 1);
  const again = ingestPerHost(db, [sample(), sample({ sampledAt: "2026-12-21T07:59:05.000Z" }), sample({ sampledAt: at(2) })], NOW);
  assertEquals(again.accepted, 1);
  assertEquals(again.duplicates, 1);
  assertEquals(again.rejected.map((x) => x.index), [1]);
  assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM host_memory_samples")[0]?.n, 2);
});

test("a mixed-version batch keeps its v1 samples", () => {
  const db = hostMemoryDb();
  const r = ingestPerHost(db, [sample({ version: 2, extra: 1 }), sample()], NOW);
  assertEquals(r.accepted, 1);
  assertEquals(r.rejected.map((x) => x.index), [0]);
});

test("retention prunes samples past the window", () => {
  const db = hostMemoryDb();
  ingestPerHost(db, [sample({ sampledAt: new Date(NOW - HOST_MEMORY_RETENTION_MS + 60_000).toISOString() }), sample()], NOW);
  assertEquals(pruneHostMemory(db, NOW + 120_000), 1);
  assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM host_memory_samples")[0]?.n, 1);
});

test("freshness: live, stale, offline", () => {
  assertEquals(hostFreshness(at(1), NOW), "live");
  assertEquals(hostFreshness(at(10), NOW), "stale");
  assertEquals(hostFreshness(at(45), NOW), "offline");
  assertEquals(hostFreshness(null, NOW), "offline");
});

test("ranges parse", () => {
  assertEquals(parseHostMemoryRange(undefined), "24h");
  assertEquals(parseHostMemoryRange("7d"), "7d");
  assertEquals(parseHostMemoryRange("1y"), null);
});

test("buckets fold worst-case values and keep gaps null (never zero, never bridged)", () => {
  const db = hostMemoryDb(["worker-1"]);
  ingestPerHost(
    db,
    [
      sample({ sampledAt: at(9.5), workerTreeRssBytes: 100, availableBytes: 900, pressure: "normal", swapInBytesPerSec: null }),
      sample({ sampledAt: at(9.2), workerTreeRssBytes: 300, availableBytes: 500, pressure: "critical", swapInBytesPerSec: null }),
      sample({ sampledAt: at(1.5), workerTreeRssBytes: 200, availableBytes: 700, pressure: null, pressureSource: null, missingWorkerCount: 1 }),
    ],
    NOW,
  );
  const pts = hostMemorySummary(db, { since: "1h", nowMs: NOW }).hosts[0]?.series ?? [];
  const idx = (minAgo: number) => pts.findIndex((p) => p.t === new Date(Math.floor((NOW - minAgo * 60_000) / 60_000) * 60_000).toISOString());
  const first = pts[idx(9.5)];
  assertEquals(first?.samples, 2);
  assertEquals(first?.workerTreeRssBytesMax, 300); // the max sampled, never the sum
  assertEquals(first?.availableBytesMin, 500);
  assertEquals(first?.pressure, "critical");
  assertEquals(first?.swapInBytesPerSecMax, null);
  for (const gap of pts.slice(idx(9.5) + 1, idx(1.5))) {
    assertEquals(gap.samples, 0);
    assertEquals(gap.workerTreeRssBytesMax, null);
    assertEquals(gap.availableBytesMin, null);
  }
  assertEquals(pts[idx(1.5)]?.partial, true);
  assertEquals(pts[idx(1.5)]?.pressure, null);
  assertEquals(bucketHostMemory([], NOW - 10 * 60_000, NOW, 60_000).length, 10);
});

test("future samples (within skew) never reach history or peak", () => {
  const db = hostMemoryDb(["worker-1"]);
  ingestPerHost(db, [sample({ sampledAt: at(30), workerTreeRssBytes: 1_000 }), sample({ sampledAt: at(-4), workerTreeRssBytes: 99_000 })], NOW);
  const h = hostMemorySummary(db, { since: "24h", nowMs: NOW }).hosts[0];
  assertEquals(h?.peakWorkerTreeRssBytes, 1_000);
  assertEquals(h?.series.reduce((n, p) => n + p.samples, 0), 1);
});

test("poller-side retention prunes without any new ingest", () => {
  const db = hostMemoryDb(["worker-1"]);
  ingestPerHost(db, [sample({ sampledAt: at(1) })], NOW);
  assertEquals(pruneHostMemoryOwned(db, NOW + HOST_MEMORY_RETENTION_MS + 120_000), 1);
  assertEquals(hostMemorySummary(db, { since: "30d", nowMs: NOW + HOST_MEMORY_RETENTION_MS + 120_000 }).hosts.length, 0);
});

test("summary reports latest, current and peak sampled RSS, coverage and gaps per host", () => {
  const db = hostMemoryDb(["worker-1", "worker-2"]);
  ingestPerHost(
    db,
    [
      sample({ sampledAt: at(50), workerTreeRssBytes: 9_000 }),
      sample({ sampledAt: at(20), workerTreeRssBytes: 5_000, missingWorkerCount: 1 }),
      sample({ sampledAt: at(1), workerTreeRssBytes: 7_000 }),
      sample({ host: "worker-2", sampledAt: at(40) }),
    ],
    NOW,
  );
  const s = hostMemorySummary(db, { since: "1h", nowMs: NOW });
  assertEquals(s.hosts.map((h) => [h.host, h.status]), [["worker-1", "live"], ["worker-2", "offline"]]);
  const w1 = s.hosts[0];
  assert(w1);
  assertEquals(w1.currentWorkerTreeRssBytes, 7_000);
  assertEquals(w1.peakWorkerTreeRssBytes, 9_000);
  assertEquals(w1.peakAt, at(50));
  assertEquals(w1.partialCoverage, true);
  assertEquals(w1.sampledBuckets, 3);
  assertEquals(w1.missingBuckets, w1.series.length - 3);
  assertEquals(s.rssIsEstimate, true);
  assertEquals(hostMemorySummary(db, { since: "1h", nowMs: NOW, host: "worker-2" }).hosts.length, 1);
});

test("the producer fixture conforms to the contract", () => {
  const fixture = JSON.parse(readFileSync(new URL("../docs/fixtures/host-memory-v1.json", import.meta.url), "utf8"));
  const db = hostMemoryDb(["worker-1"]);
  const r = ingestPerHost(db, fixture.samples, Date.parse("2026-12-21T07:02:00.000Z"));
  assertEquals(r.rejected, []);
  assertEquals(r.accepted, fixture.samples.length);
});

test("SQLite combines samples into buckets (integer division), one row per bucket", () => {
  const db = hostMemoryDb(["worker-1"]);
  // 24h range, 5-minute buckets: 08:00 NOW, 07:50–07:54 → one bucket.
  ingestPerHost(db, [sample({ sampledAt: at(10) }), sample({ sampledAt: at(9) }), sample({ sampledAt: at(8) })], NOW);
  const rows = bucketRows(db, "worker-1", at(60), new Date(NOW).toISOString(), 5 * 60_000);
  assertEquals(rows.length, 1);
  assertEquals(rows[0]?.n, 3);
});

test("history and peak use the exact range cutoff, not the bucket-aligned one", () => {
  const db = hostMemoryDb(["worker-1"]);
  const now = NOW + 29 * 60_000; // 08:29; 7d buckets are 30 min, so the aligned cutoff would be 08:00
  const old = new Date(now - 7 * 86_400_000 - 10 * 60_000).toISOString(); // 08:19 seven days ago: out of range
  ingestPerHost(db, [sample({ sampledAt: at(1), workerTreeRssBytes: 1_000 })], NOW);
  db.run("INSERT INTO host_memory_samples (host, sampled_at, received_at, version, source, worker_tree_rss_bytes) VALUES ('worker-1', ?, ?, 1, 't', 99000)", [old, old]);
  const h = hostMemorySummary(db, { since: "7d", nowMs: now }).hosts[0];
  assertEquals(h?.peakWorkerTreeRssBytes, 1_000);
  assertEquals(h?.series.reduce((n, p) => n + p.samples, 0), 1);
});

test("impossible calendar dates are rejected, never rolled over into another bucket or a dedupe collision", () => {
  const db = hostMemoryDb(["worker-1"]);
  const now = Date.parse("2026-03-02T00:05:00.000Z");
  for (const sampledAt of ["2026-02-30T00:00:00Z", "2026-02-31T00:00:00.000Z", "2026-02-29T00:00:00Z"]) {
    const v = validateHostMemorySample(sample({ sampledAt }), now);
    assertEquals(v.ok, false, sampledAt);
  }
  // A valid sample at the rolled-over instant is still accepted after the invalid one is rejected.
  const r = ingestPerHost(db, [sample({ sampledAt: "2026-02-30T00:00:00Z" }), sample({ sampledAt: "2026-03-02T00:00:00Z" })], now);
  assertEquals(r.accepted, 1);
  assertEquals(r.duplicates, 0);
  assertEquals(r.rejected.length, 1);
  assertEquals(validateHostMemorySample(sample({ sampledAt: "2026-03-02T00:00:00.5Z" }), now).ok, true);
});

test("unknown worker coverage is reported distinctly, never as complete", () => {
  const db = hostMemoryDb(["worker-1", "worker-2"]);
  ingestPerHost(
    db,
    [sample({ sampledAt: at(5), workerCount: null, missingWorkerCount: null }), sample({ host: "worker-2", sampledAt: at(5) })],
    NOW,
  );
  const [w1, w2] = hostMemorySummary(db, { since: "1h", nowMs: NOW }).hosts;
  assertEquals(w1?.unknownCoverage, true);
  assertEquals(w1?.partialCoverage, false);
  assertEquals(w1?.series.some((p) => p.coverageUnknown), true);
  assertEquals(w2?.unknownCoverage, false);
});
