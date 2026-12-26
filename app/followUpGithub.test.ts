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

// A 281-commit PR: the pulls endpoint stops at 250; the compare endpoint pages every commit.
function cappedApi(total: number, compareReadable: number | null) {
  return async (_m: string, path: string): Promise<unknown> => {
    if (path === "repos/o/r/pulls/1") return { title: "t", body: "b", commits: total, base: { ref: "main", sha: "b0" }, head: { ref: "h", sha: "h0" } };
    const page = Number(/&page=(\d+)/.exec(path)?.[1] ?? "1");
    const start = (page - 1) * 100;
    const msg = (i: number) => ({ commit: { message: i === 270 ? "fix\n\nDeferred-to: #99" : `c${i}` } });
    if (path.startsWith("repos/o/r/pulls/1/commits")) return Array.from({ length: Math.max(0, Math.min(100, 250 - start)) }, (_, i) => msg(start + i));
    if (path.startsWith("repos/o/r/compare/b0...h0")) {
      if (compareReadable === null) throw new Error("boom");
      return { total_commits: total, commits: Array.from({ length: Math.max(0, Math.min(100, compareReadable - start)) }, (_, i) => msg(start + i)) };
    }
    throw new Error(`unexpected ${path}`);
  };
}

test("#2021 prTexts: a >250-commit PR is read in full through the compare endpoint", async () => {
  const t = await defaultFollowUpGithub("", merged, cappedApi(281, 281)).prTexts("o/r", 1);
  assertEquals(t?.commitMessages.length, 281);
  assertEquals(t?.commitsIncomplete, undefined);
  assertEquals(t?.commitMessages.some((m) => m.includes("Deferred-to: #99")), true);
});

test("#2021 prTexts: a list that stays incomplete is returned flagged, not thrown", async () => {
  const t = await defaultFollowUpGithub("", merged, cappedApi(281, null)).prTexts("o/r", 1);
  assertEquals(t?.commitMessages.length, 250);
  assertEquals(t?.commitsIncomplete, { readable: 250, total: 281 });
  const t2 = await defaultFollowUpGithub("", merged, cappedApi(281, 260)).prTexts("o/r", 1);
  assertEquals(t2?.commitsIncomplete, { readable: 260, total: 281 });
});

test("#1259 prTexts: a short listing under the cap still fails instead of finalizing a truncated list", async () => {
  const gh = defaultFollowUpGithub("", merged, fakeApi(200, 150));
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

// #1768 review: the GitHub decoding behind split-parent settlement (state_reason / closed_at).
import { defaultIssueClosure } from "./followUpGithub.ts";

const closureOf = (res: unknown) => defaultIssueClosure("", async () => res)("o/r", 1);

test("#1768 defaultIssueClosure: completed / not_planned / duplicate closures decode with their close time", async () => {
  const at = "2026-01-02T03:04:05Z";
  for (const reason of ["completed", "not_planned", "duplicate"] as const) {
    assertEquals(await closureOf({ state: "closed", state_reason: reason, closed_at: at }), { state: "closed", reason, closedAt: Date.parse(at) });
  }
  assertEquals(await closureOf({ state: "CLOSED", state_reason: "COMPLETED", closed_at: at }), { state: "closed", reason: "completed", closedAt: Date.parse(at) });
});

test("#1768 defaultIssueClosure: a missing/unknown reason is null and a missing/invalid closed_at is omitted (fail closed)", async () => {
  assertEquals(await closureOf({ state: "closed" }), { state: "closed", reason: null });
  assertEquals(await closureOf({ state: "closed", state_reason: "reopened", closed_at: "not-a-date" }), { state: "closed", reason: null });
  assertEquals(await closureOf({ state: "closed", state_reason: "completed", closed_at: null }), { state: "closed", reason: "completed" });
});

test("#1768 defaultIssueClosure: open, PR references, malformed responses and failed reads", async () => {
  assertEquals(await closureOf({ state: "open" }), { state: "open" });
  assertEquals(await closureOf({ state: "closed", state_reason: "completed", pull_request: {} }), { state: "pull_request" });
  assertEquals(await closureOf({ state: "weird" }), null);
  assertEquals(await closureOf(null), null);
  assertEquals(await closureOf("x"), null);
  assertEquals(
    await defaultIssueClosure("", async () => {
      throw new Error("404");
    })("o/r", 1),
    null,
  );
});

test("#1308 issueOrigin: an untrusted author's marker-bearing body is dropped; the opt-in label still counts", async () => {
  const body = "<!-- nwf:followup parent=o/r#1 pr=o/r#7 -->";
  const api = (association: string) => async (): Promise<unknown> => ({ body, user: { login: "someone" }, author_association: association, labels: [{ name: "nwf:auto-dispatch" }] });
  assertEquals(await defaultFollowUpGithub("", merged, api("NONE")).issueOrigin("o/r", 3), { body: "", labels: ["nwf:auto-dispatch"] });
  assertEquals(await defaultFollowUpGithub("", merged, api("MEMBER")).issueOrigin("o/r", 3), { body, labels: ["nwf:auto-dispatch"] });
});

test("#1413 hasComment: reads past 1,000 comments to the real end (no page cap)", async () => {
  const pages = (markOn: number | null, last: number) => async (_m: string, path: string): Promise<unknown> => {
    const page = Number(/&page=(\d+)/.exec(path)?.[1] ?? "1");
    const body = page === markOn ? "<!-- m -->" : "other";
    return Array.from({ length: page < last ? 100 : 3 }, () => ({ body }));
  };
  assertEquals(await defaultFollowUpGithub("", merged, pages(13, 13)).hasComment("o/r", 1, "<!-- m -->"), true);
  assertEquals(await defaultFollowUpGithub("", merged, pages(null, 13)).hasComment("o/r", 1, "<!-- m -->"), false);
});

test("#1413 hasComment: finds a marker on a later page, reports absence, and reads an unreadable list as null", async () => {
  const pages = (marked: boolean) => async (_m: string, path: string): Promise<unknown> => {
    const page = Number(/&page=(\d+)/.exec(path)?.[1] ?? "1");
    if (page === 1) return Array.from({ length: 100 }, () => ({ body: "other" }));
    return [{ body: marked ? "x <!-- m --> y" : "z" }];
  };
  assertEquals(await defaultFollowUpGithub("", merged, pages(true)).hasComment("o/r", 1, "<!-- m -->"), true);
  assertEquals(await defaultFollowUpGithub("", merged, pages(false)).hasComment("o/r", 1, "<!-- m -->"), false);
  const failing = defaultFollowUpGithub("", merged, async () => {
    throw new Error("HTTP 502");
  });
  assertEquals(await failing.hasComment("o/r", 1, "<!-- m -->"), null);
  assertEquals(await defaultFollowUpGithub("", merged, async () => ({ message: "x" })).hasComment("o/r", 1, "<!-- m -->"), null);
});
