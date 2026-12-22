// Issue #1831: the backlog page budget is judged relative to the sweep interval, so the default
// PT12H cadence (every sweep sees ~12h of lag) reads the NORMAL budget, not the backlog one.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { AGENT_INSTANCE_MAX_PAGES, BACKLOG_LAG_MS, BACKLOG_PAGE_MULTIPLIER, frictionIntervalMs, newRegionMaxPages } from "./friction.ts";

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
