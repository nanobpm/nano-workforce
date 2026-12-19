import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { followUpLaunchedSince } from "./autoAccept.ts";
import { defaultFollowUpGithub } from "./followUpGithub.ts";

function fakeApi(totalCommits: number, readable: number) {
  return async (_m: string, path: string): Promise<unknown> => {
    if (path === "repos/o/r/pulls/1") return { title: "t", body: "b", commits: totalCommits, base: { ref: "main" }, head: { ref: "h" } };
    const page = Number(/&page=(\d+)/.exec(path)?.[1] ?? "1");
    const start = (page - 1) * 100;
    const n = Math.max(0, Math.min(100, readable - start));
    return Array.from({ length: n }, (_, i) => ({ commit: { message: `c${start + i}` } }));
  };
}
const merged = async () => false;

test("#1259 prTexts: a complete commit listing is returned", async () => {
  const gh = defaultFollowUpGithub("", merged, fakeApi(150, 150));
  assertEquals((await gh.prTexts("o/r", 1))?.commitMessages.length, 150);
});

test("#1259 prTexts: a >250-commit PR (endpoint cap) fails instead of finalizing a truncated list", async () => {
  const gh = defaultFollowUpGithub("", merged, fakeApi(300, 250));
  await assertRejects(() => gh.prTexts("o/r", 1));
});

test("#1259 prTexts: an unreadable commits page fails instead of truncating", async () => {
  const base = fakeApi(150, 150);
  const gh = defaultFollowUpGithub("", merged, async (m, p) => (p.includes("page=2") ? null : base(m, p)));
  await assertRejects(() => gh.prTexts("o/r", 1));
});

function fakeData(row: Record<string, string | null>): DataLayer {
  const db = { all: () => [row] };
  // biome-ignore lint/plugin: minimal DataLayer fake for a single read
  return { source: () => ({ db }) } as unknown as DataLayer;
}

test("#1259 followUpLaunchedSince: a dismissed old terminal run (updated_at bumped) is NOT a launch", () => {
  const at = "2026-12-17T10:00:00.000Z";
  const data = fakeData({ process_key: "1", created_at: "2026-01-01T00:00:00.000Z", updated_at: at, acknowledged_at: at });
  assertEquals(followUpLaunchedSince(data, "o/r#1", "2026-12-17T09:00:00.000Z"), false);
});

test("#1259 followUpLaunchedSince: a re-seeded run after the claim is a launch", () => {
  const data = fakeData({ process_key: "1", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-12-17T10:00:00.000Z", acknowledged_at: null });
  assertEquals(followUpLaunchedSince(data, "o/r#1", "2026-12-17T09:00:00.000Z"), true);
});

test("#1259 followUpLaunchedSince: a run launched after the claim and then dismissed IS a launch (launched_at)", () => {
  const data = fakeData({
    process_key: "1",
    created_at: "2026-01-01T00:00:00.000Z",
    launched_at: "2026-12-17T09:30:00.000Z",
    updated_at: "2026-12-17T10:00:00.000Z",
    acknowledged_at: "2026-12-17T10:00:00.000Z",
  });
  assertEquals(followUpLaunchedSince(data, "o/r#1", "2026-12-17T09:00:00.000Z"), true);
});

test("#1259 followUpLaunchedSince: an old launch dismissed after the claim is NOT a launch (launched_at)", () => {
  const data = fakeData({
    process_key: "1",
    created_at: "2026-01-01T00:00:00.000Z",
    launched_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-17T10:00:00.000Z",
    acknowledged_at: "2026-12-17T10:00:00.000Z",
  });
  assertEquals(followUpLaunchedSince(data, "o/r#1", "2026-12-17T09:00:00.000Z"), false);
});

test("#1259 prTexts: returns GitHub's merged_at", async () => {
  const gh = defaultFollowUpGithub("", async () => true, async (_m, p) =>
    p.includes("/commits") ? [] : { title: "t", body: "", commits: 0, merged_at: "2026-12-01T00:00:00Z", base: { ref: "main" }, head: { ref: "h" } },
  );
  assertEquals((await gh.prTexts("o/r", 1))?.mergedAt, "2026-12-01T00:00:00Z");
});

test("#1259 issueState: a rejecting transport (e.g. 404 for a deleted issue) reads as unreadable (null), not a throw", async () => {
  const gh = defaultFollowUpGithub("", merged, async () => {
    throw new Error("HTTP 404");
  });
  assertEquals(await gh.issueState("o/r", 9), null);
});
