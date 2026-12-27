// Issue #1831: the backlog page budget is judged relative to the sweep interval, so the default
// PT12H cadence (every sweep sees ~12h of lag) reads the NORMAL budget, not the backlog one.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import {
  AGENT_INSTANCE_BYTE_CAP,
  AGENT_INSTANCE_MAX_PAGES,
  AGENT_INSTANCE_PAGE_SIZE,
  BACKLOG_LAG_MS,
  BACKLOG_PAGE_MULTIPLIER,
  frictionIntervalMs,
  HISTORY_SWEEP_BYTE_CAP,
  listWindowAgentInstances,
  newRegionBudget,
  newRegionMaxPages,
} from "./friction.ts";

const HOUR = 60 * 60 * 1000;
const now = new Date("2026-12-21T12:00:00.000Z");
const behind = (ms: number): string => new Date(now.getTime() - ms).toISOString();
const PT12H = 12 * HOUR;

test("newRegionMaxPages: a watermark ~one default interval behind reads the normal budget", () => {
  assertEquals(newRegionMaxPages(behind(PT12H + 5 * 60 * 1000), now, PT12H), AGENT_INSTANCE_MAX_PAGES);
  assertEquals(newRegionMaxPages(behind(PT12H + BACKLOG_LAG_MS), now, PT12H), AGENT_INSTANCE_MAX_PAGES);
});

test("newRegionMaxPages: lag well past interval + BACKLOG_LAG_MS reads the backlog budget", () => {
  assertEquals(newRegionMaxPages(behind(PT12H + BACKLOG_LAG_MS + HOUR), now, PT12H), AGENT_INSTANCE_MAX_PAGES * BACKLOG_PAGE_MULTIPLIER);
  assertEquals(newRegionMaxPages(behind(72 * HOUR), now, PT12H), AGENT_INSTANCE_MAX_PAGES * BACKLOG_PAGE_MULTIPLIER);
});

test("newRegionMaxPages: no prior watermark reads the normal budget", () => {
  assertEquals(newRegionMaxPages(null, now, PT12H), AGENT_INSTANCE_MAX_PAGES);
});

test("newRegionMaxPages: the default interval is the configured friction interval (PT12H by default)", () => {
  const prev = process.env.NANO_FRICTION_INTERVAL;
  delete process.env.NANO_FRICTION_INTERVAL;
  try {
    assertEquals(frictionIntervalMs(), PT12H);
    assertEquals(newRegionMaxPages(behind(PT12H + HOUR), now), AGENT_INSTANCE_MAX_PAGES);
  } finally {
    if (prev !== undefined) process.env.NANO_FRICTION_INTERVAL = prev;
  }
});

// Issue #1952: ~30 KB agent-instance summaries (~3 MB per 100-row page) filled the 32 MiB byte cap in
// ~11 pages, so the backlog page multiplier never applied and the sweep fell further behind daily.
test("a backlog of ~30 KB instances catches up within a bounded number of sweeps (#1952)", async () => {
  const KB30 = 30 * 1024;
  const total = 12_000; // ~4 days of backlog at the observed rate
  const start = Date.parse("2026-12-17T00:00:00.000Z");
  const instant = (i: number): string => new Date(start + i * 1000).toISOString();
  const engine = {
    searchAgentInstancesPage: async (q: { page?: { after?: string; limit?: number }; filter?: { lastUpdatedDate?: { $gt?: string } } }) => {
      const gt = Date.parse(q.filter?.lastUpdatedDate?.$gt ?? "1970-01-01T00:00:00.000Z");
      const from = q.page?.after ? Number(q.page.after) : Math.max(0, Math.floor((gt - start) / 1000) + 1);
      const to = Math.min(total, from + AGENT_INSTANCE_PAGE_SIZE);
      const items = [];
      for (let i = from; i < to; i++) items.push({ agentInstanceKey: `R${i}`, status: "COMPLETED", completionDate: instant(i), lastUpdatedDate: instant(i) });
      return { items, page: to < total ? { endCursor: String(to) } : {}, responseBytes: items.length * KB30 };
    },
  };
  const sweepNow = new Date("2026-12-21T00:00:00.000Z");
  let watermark = new Date(start - 1000).toISOString();
  let sweeps = 0;
  for (; sweeps < 10; sweeps++) {
    const budget = newRegionBudget(watermark, sweepNow, PT12H);
    const listed = await listWindowAgentInstances(engine as never, { readStart: watermark, windowEnd: sweepNow.toISOString() }, budget);
    if (listed.lastInstant !== null) watermark = listed.lastInstant;
    if (!listed.truncated) break;
    // A backlogged read must get well past the un-scaled 32 MiB cap (~11 pages of ~30 KB summaries).
    assertEquals(listed.pages > Math.ceil(AGENT_INSTANCE_BYTE_CAP / (AGENT_INSTANCE_PAGE_SIZE * KB30)) * 2, true);
  }
  assertEquals(watermark, instant(total - 1));
  assertEquals(sweeps < 4, true, `caught up in ${sweeps + 1} sweeps`);
});

test("newRegionBudget scales the byte cap with the page budget while backlogged (#1952)", () => {
  assertEquals(newRegionBudget(behind(72 * HOUR), now, PT12H), {
    maxPages: AGENT_INSTANCE_MAX_PAGES * BACKLOG_PAGE_MULTIPLIER,
    maxBytes: AGENT_INSTANCE_BYTE_CAP * BACKLOG_PAGE_MULTIPLIER,
    historyBytes: HISTORY_SWEEP_BYTE_CAP * BACKLOG_PAGE_MULTIPLIER, // #2030
  });
  assertEquals(newRegionBudget(behind(PT12H), now, PT12H), {
    maxPages: AGENT_INSTANCE_MAX_PAGES,
    maxBytes: AGENT_INSTANCE_BYTE_CAP,
    historyBytes: HISTORY_SWEEP_BYTE_CAP,
  });
});
