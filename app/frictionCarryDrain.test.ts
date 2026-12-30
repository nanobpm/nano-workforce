// Issue #1831: the friction `#carry` chain must drain, the analysis start must advance, the summary
// must tell fresh from carried windows, and a backlogged sweep must read a larger page budget.
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import {
  AGENT_INSTANCE_MAX_PAGES,
  BACKLOG_PAGE_MULTIPLIER,
  CARRY_MAX_AGE_MS,
  FRICTION_EXPIRED_RETENTION_MS,
  captureFrictionFromJob,
  collapseExpired,
  collectFriction,
  type FrictionConfig,
  type FrictionSignal,
  frictionIntervalMs,
  frictionLagMs,
  frictionSweepLag,
  newRegionMaxPages,
  splitExpiredCarry,
  summaryMarkdown,
  sweepWindowLabel,
} from "./friction.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const CONFIG: FrictionConfig = { repo: "acme/friction", minOccurrences: 1, minRuns: 1, digestMaxChars: 24000, leaseMs: 3_600_000, verifyRuns: 3 };
const empty = {
  searchAgentInstancesPage: async () => ({ items: [], page: {} }),
  searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
  searchJobsPage: async () => ({ items: [], page: {} }),
  searchIncidentsPage: async () => ({ items: [], page: {} }),
} as never;

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-friction-carry-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

const sig = (id: string, fp: string, occurredAt: string | null): FrictionSignal => ({ id, kind: "tool_error", runKey: `pi:${id}`, runUrl: null, fingerprint: fp, excerpt: "x", occurredAt });
// Letters, not digits: digits fold to `<n>` in fingerprints, collapsing groups.
const word = (n: number): string => n.toString(26).replace(/[0-9a-p]/g, (c) => String.fromCharCode(97 + Number.parseInt(c, 26)));

test("splitExpiredCarry ages out by occurredAt, else the sweep start", () => {
  const { kept, expired } = splitExpiredCarry(
    [sig("old", "a", "2026-01-01T00:00:00.000Z"), sig("new", "b", "2026-01-03T00:00:00.000Z"), sig("nul", "c", null)],
    "2026-01-01T00:00:00.000Z",
    "2026-01-02T00:00:00.000Z",
  );
  assertEquals(kept.map((s) => s.id), ["new"]);
  assertEquals(expired.map((s) => s.id), ["old", "nul"]);
});

test("splitExpiredCarry ages a timestamp-less signal by its first-seen time, not a historical sweep start (#1831)", () => {
  // Catch-up: the carry sweep's window start is 48h old, but this incident/failed job was first
  // collected just now, so it must be carried rather than expired before the analyst sees it.
  const fresh: FrictionSignal = { ...sig("inc", "a", null), firstSeenAt: "2026-01-03T00:00:00.000Z" };
  const stale: FrictionSignal = { ...sig("job", "b", null), firstSeenAt: "2026-01-01T00:00:00.000Z" };
  const { kept, expired } = splitExpiredCarry([fresh, stale], "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z");
  assertEquals(kept.map((s) => s.id), ["inc"]);
  assertEquals(expired.map((s) => s.id), ["job"]);
});

test("collapseExpired renders one count line per group, largest first", () => {
  const out = collapseExpired([sig("1", "a", null), sig("2", "b", null), sig("3", "b", null)]).split("\n");
  assertEquals(out.length, 2);
  assert(out[0]?.startsWith("2× ") && out[0].includes("b"), out[0] ?? "");
  assert(out[1]?.startsWith("1× "), out[1] ?? "");
});

test("sweepWindowLabel / summary report fresh and carried windows separately", () => {
  assertEquals(sweepWindowLabel({ start: "A", end: "B" }), "A → B");
  assertEquals(sweepWindowLabel({ start: "A", end: "B", fresh: "A" }), "A → B");
  assertEquals(sweepWindowLabel({ start: "Z", end: "Y", fresh: "X" }), "new window X → Y; carried from Z");
  const md = summaryMarkdown(
    { window_start: "Z", window_end: "Y", fresh_window_start: "X", runs_swept: 1, signal_count: 2, carry_expired: 5 },
    { created: [], updated: [], skipped: 0 },
    "http://h",
  );
  assert(md.includes("new window X → Y; carried from Z"), md);
  assert(md.includes("Aged out 5 carried signal(s)"), md);
});

test("a backlogged sweep reads a larger page budget; lag is exposed", () => {
  const now = new Date("2026-01-02T00:00:00.000Z");
  assertEquals(frictionLagMs(null, now), null);
  assertEquals(frictionLagMs("2026-01-01T00:00:00.000Z", now), 24 * 3_600_000);
  assertEquals(newRegionMaxPages(null, now), AGENT_INSTANCE_MAX_PAGES);
  assertEquals(newRegionMaxPages("2026-01-01T23:00:00.000Z", now), AGENT_INSTANCE_MAX_PAGES);
  assertEquals(newRegionMaxPages("2026-01-01T00:00:00.000Z", now), AGENT_INSTANCE_MAX_PAGES * BACKLOG_PAGE_MULTIPLIER);
});

test("issue #1831: the backlog threshold is relative to the sweep interval (default PT12H)", () => {
  const now = new Date("2026-01-02T00:00:00.000Z");
  const intervalMs = frictionIntervalMs();
  assertEquals(intervalMs, 12 * 3_600_000);
  // ~12h behind is the normal cadence at the default interval: normal page budget.
  assertEquals(newRegionMaxPages("2026-01-01T12:00:00.000Z", now, intervalMs), AGENT_INSTANCE_MAX_PAGES);
  assertEquals(newRegionMaxPages("2026-01-01T11:55:00.000Z", now, intervalMs), AGENT_INSTANCE_MAX_PAGES);
  // Well past interval + BACKLOG_LAG_MS (12h + 6h): backlogged.
  assertEquals(newRegionMaxPages("2026-01-01T04:00:00.000Z", now, intervalMs), AGENT_INSTANCE_MAX_PAGES * BACKLOG_PAGE_MULTIPLIER);
});

test("issue #1831: a carry chain overflowing the digest budget drains and analysisStart advances", async () => {
  await withData(async (data) => {
    const db = data.source().db;
    // A stale carry inherited from long ago, as on the reported install.
    await data
      .open()
      .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, error, created_at, updated_at) VALUES ('OLD#carry', ?, ?, 'unanalysed', 0, 40, 'partially adopted by sweep OLD', ?, ?)", [
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T02:00:00.000Z",
        "2026-01-01T02:00:00.000Z",
        "2026-01-01T02:00:00.000Z",
      ]);
    for (let i = 0; i < 40; i++)
      await data
        .open()
        .exec("INSERT INTO friction_signals (id, sweep_key, kind, run_key, run_url, fingerprint, excerpt, created_at, occurred_at) VALUES (?, 'OLD#carry', 'tool_error', ?, NULL, ?, 'x', ?, ?)", [
          `old${i}`,
          `pi:old${i}`,
          `fp-old-${word(i)}`,
          "2026-01-01T02:00:00.000Z",
          "2026-01-01T01:00:00.000Z",
        ]);
    let now = new Date("2026-01-03T00:00:00.000Z");
    const starts: string[] = [];
    let expiredTotal = 0;
    // Fresh signals overflow the budget on every sweep for 36 hourly sweeps, then stop.
    for (let pass = 0; pass < 64; pass++) {
      if (pass < 36)
        for (let i = 0; i < 15; i++)
          await captureFrictionFromJob(
            data,
            { processInstanceKey: `P${pass}-${i}`, jobKey: `J${pass}-${i}`, variables: { friction: [{ what: `fresh ${word(pass * 100 + i)} ${"y".repeat(200)}`, surface: "AGENTS.md" }] } },
            new Date(now.getTime() - 60_000),
          );
      const res = await collectFriction({ data, engine: empty, sweepKey: `S${pass}`, now, config: { ...CONFIG, digestMaxChars: 2000 }, baseUrl: "http://h" });
      starts.push(res.windowStart);
      expiredTotal += res.carryExpired ?? 0;
      // The analysis never reaches back further than the carry age bound (+ the 1 h read overlap).
      assert(Date.parse(res.windowStart) >= now.getTime() - CARRY_MAX_AGE_MS - 3_600_000, `pass ${pass}: analysis start ${res.windowStart} is pinned`);
      if (res.carriedFrom) assert(res.digest.includes("carried from"), res.digest.slice(0, 200));
      // Release the analysis (`filed`) so the next sweep is not blocked by a live holder.
      await db.exec("UPDATE friction_sweeps SET status = 'filed' WHERE sweep_key = ?", [`S${pass}`]);
      now = new Date(now.getTime() + 3_600_000);
    }
    assert(expiredTotal >= 40, `the stale carry is aged out (expired ${expiredTotal})`);
    assertEquals(db.all<{ status: string }>("SELECT status FROM friction_sweeps WHERE sweep_key = 'OLD#carry'")[0]?.status, "resumed");
    const recorded = db.all<{ n: number }>("SELECT SUM(carry_expired) AS n FROM friction_sweeps")[0]?.n ?? 0;
    assertEquals(recorded, expiredTotal, "every dropped signal is recorded on a sweep row");
    // Once fresh friction stops, the chain drains completely within K sweeps.
    const left = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM friction_signals WHERE sweep_key IN (SELECT sweep_key FROM friction_sweeps WHERE status = 'unanalysed')")[0]?.n;
    assertEquals(left, 0, "the carry chain drained");
    assert(Date.parse(starts.at(-1) ?? "") > Date.parse(starts[0] ?? ""), "analysisStart advances");
    const lag = frictionSweepLag(data, now);
    assertEquals(lag.lagMs, 3_600_000);
  });
});

async function seedStranded(data: DataLayer, key: string, n: number, at: string, prefix: string, pad = ""): Promise<void> {
  await data
    .open()
    .exec("INSERT INTO friction_sweeps (sweep_key, window_start, window_end, status, runs_swept, signal_count, error, created_at, updated_at) VALUES (?, ?, ?, 'unanalysed', 0, ?, 'partially adopted by sweep X', ?, ?)", [key, at, at, n, at, at]);
  for (let i = 0; i < n; i++)
    await data
      .open()
      .exec("INSERT INTO friction_signals (id, sweep_key, kind, run_key, run_url, fingerprint, excerpt, created_at, occurred_at) VALUES (?, ?, 'tool_error', ?, NULL, ?, ?, ?, ?)", [
        `${prefix}${i}`,
        key,
        `pi:${prefix}${i}`,
        `fp-${prefix}-${word(i)}`,
        `x${pad}`,
        at,
        at,
      ]);
}

test("review: fresh overflow is carried even when every adopted stranded signal aged out", async () => {
  await withData(async (data) => {
    const now = new Date("2026-01-03T00:00:00.000Z");
    await seedStranded(data, "OLD#carry", 3, "2026-01-01T00:00:00.000Z", "old");
    for (let i = 0; i < 15; i++)
      await captureFrictionFromJob(
        data,
        { processInstanceKey: `P${i}`, jobKey: `J${i}`, variables: { friction: [{ what: `fresh ${word(i)} ${"y".repeat(200)}`, surface: "AGENTS.md" }] } },
        new Date(now.getTime() - 60_000),
      );
    const res = await collectFriction({ data, engine: empty, sweepKey: "S0", now, config: { ...CONFIG, digestMaxChars: 2000 }, baseUrl: "http://h" });
    assertEquals(res.carryExpired, 3);
    const carried = data.source().db.all<{ n: number }>("SELECT COUNT(*) AS n FROM friction_signals WHERE sweep_key = 'S0#carry'")[0]?.n ?? 0;
    assert(carried > 0, "fresh groups the digest cannot show are carried, not stored on S0");
    assert(!res.digest.endsWith("[digest truncated]"), "nothing stored on S0 is hidden from the analyst");
  });
});

test("review: an aged-out incident the engine still lists is not re-collected", async () => {
  await withData(async (data) => {
    const now = new Date("2026-01-03T00:00:00.000Z");
    await seedStranded(data, "OLD#carry", 0, "2026-01-01T00:00:00.000Z", "x");
    await data
      .open()
      .exec("INSERT INTO friction_signals (id, sweep_key, kind, run_key, run_url, fingerprint, excerpt, created_at, occurred_at) VALUES ('incident:9', 'OLD#carry', 'incident', 'pi:9', NULL, 'boom', 'x', ?, NULL)", ["2026-01-01T00:00:00.000Z"]);
    const engine = { ...(empty as object), searchIncidentsPage: async ({ filter }: { filter?: { state?: string } } = {}) => ({ items: filter?.state === "ACTIVE" ? [{ incidentKey: "9", processInstanceKey: "9", errorType: "X", errorMessage: "boom", elementId: "e" }] : [], page: {} }) } as never;
    const first = await collectFriction({ data, engine, sweepKey: "S0", now, config: CONFIG, baseUrl: "http://h" });
    assertEquals(first.carryExpired, 1);
    await data.open().exec("UPDATE friction_sweeps SET status = 'filed' WHERE sweep_key = 'S0'");
    const second = await collectFriction({ data, engine, sweepKey: "S1", now: new Date(now.getTime() + 3_600_000), config: CONFIG, baseUrl: "http://h" });
    assertEquals(second.signalCount ?? 0, 0, "the expired incident is fenced by its tombstone");
  });
});

test("review: live oversized stranded work propagates through #carry and then drains", async () => {
  await withData(async (data) => {
    const db = data.source().db;
    let now = new Date("2026-01-03T00:00:00.000Z");
    await seedStranded(data, "LIVE#carry", 30, new Date(now.getTime() - 3_600_000).toISOString(), "live", ` ${"z".repeat(150)}`);
    let sawCarry = false;
    for (let pass = 0; pass < 20; pass++) {
      for (let i = 0; i < 10 && pass < 2; i++)
        await captureFrictionFromJob(
          data,
          { processInstanceKey: `P${pass}-${i}`, jobKey: `J${pass}-${i}`, variables: { friction: [{ what: `fresh ${word(pass * 100 + i)} ${"y".repeat(200)}`, surface: "AGENTS.md" }] } },
          new Date(now.getTime() - 60_000),
        );
      await collectFriction({ data, engine: empty, sweepKey: `S${pass}`, now, config: { ...CONFIG, digestMaxChars: 2000 }, baseUrl: "http://h" });
      const carry = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM friction_signals WHERE sweep_key = ?", [`S${pass}#carry`])[0]?.n ?? 0;
      if (carry > 0) sawCarry = true;
      await db.exec("UPDATE friction_sweeps SET status = 'filed' WHERE sweep_key = ?", [`S${pass}`]);
      now = new Date(now.getTime() + 3_600_000);
    }
    assert(sawCarry, "a nonempty #carry was created");
    const left = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM friction_signals WHERE sweep_key IN (SELECT sweep_key FROM friction_sweeps WHERE status = 'unanalysed')")[0]?.n;
    assertEquals(left, 0, "the carry chain drained once adopted");
  });
});

test("issue #1837: tombstones past retention are pruned unless a watched fix's regression window needs them", async () => {
  await withData(async (data) => {
    const db = data.source().db;
    const now = new Date("2026-06-01T00:00:00.000Z");
    const old = new Date(now.getTime() - FRICTION_EXPIRED_RETENTION_MS - 86_400_000).toISOString();
    const recent = new Date(now.getTime() - 86_400_000).toISOString();
    const ins = (id: string, expiredAt: string, occurredAt: string | null) =>
      data
        .open()
        .exec("INSERT INTO friction_expired_signals (id, kind, sweep_key, expired_at, fingerprint, run_key, run_url, occurred_at) VALUES (?, 'incident', 'X', ?, 'fp', 'r', NULL, ?)", [id, expiredAt, occurredAt]);
    await ins("stale", old, "2026-01-01T00:00:00.000Z");
    await ins("stale-null", old, null);
    await ins("watched", old, "2026-03-01T00:00:00.000Z");
    await ins("fresh", recent, "2026-01-01T00:00:00.000Z");
    await data
      .open()
      .exec("INSERT INTO friction_fixes (repo, issue_number, version, deployed_at, status, created_at) VALUES ('acme/friction', 1, 'v1', '2026-02-01T00:00:00.000Z', 'verified', ?)", [old]);
    await collectFriction({ data, engine: empty, sweepKey: "S1837", now, config: CONFIG, baseUrl: "http://h" });
    const ids = db.all<{ id: string }>("SELECT id FROM friction_expired_signals ORDER BY id").map((r) => r.id);
    assertEquals(ids, ["fresh", "watched"]);
  });
});
