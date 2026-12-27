// Issue #1498: merge-conflict hot-spot tracking — recording episodes with their files, ranking files
// over the 7-day window, the read-model view the Velocity page renders, and the deduplicated split
// issue filed once a file crosses the threshold. Runs against the REAL migration on in-memory SQLite.
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertEquals } from "#test-assert";
import {
  fileHotspotIssues,
  hotspotIssueMarker,
  STALE_CLAIM_MS,
  type HotspotStore,
  parseHotspotThreshold,
  rankHotspots,
  recordConflictObservation,
  splitIssueText,
} from "./conflictHotspots.ts";
import { serialTx } from "./serialTx.ts";
import { baseCacheRef, conflictingFilesAgainstBase, parseMergeTreeConflicts, safeRef } from "./mergeTreeCheck.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MIGRATION = fileURLToPath(new URL("../db/migrations/252_conflict_hotspots.sql", import.meta.url));

const sqlArgs = (params: unknown[] = []): SQLInputValue[] =>
  params.map((p) => (p === undefined || p === null ? null : typeof p === "number" || typeof p === "string" ? p : String(p)));

function store(): { db: DatabaseSync; data: HotspotStore } {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(MIGRATION, "utf8"));
  const data: HotspotStore = {
    source: () => ({
      db: {
        all<T>(sql: string, params?: unknown[]): T[] {
          const rows: unknown[] = db.prepare(sql).all(...sqlArgs(params));
          return rows.map((r) => {
            const row: T = JSON.parse(JSON.stringify(r));
            return row;
          });
        },
      },
    }),
    open: () => {
      let inTx = false;
      const exec = async (sql: string, params?: unknown[]) => ({ changed: Number(db.prepare(sql).run(...sqlArgs(params)).changes) });
      return {
        // A bare write outside `serialTx` could join another handler's open transaction on the shared
        // connection and be rolled back with it; every write must be its own queued transaction.
        exec: async () => {
          throw new Error("unserialized write: use serialTx");
        },
        async tx<T>(fn: (t: { exec: typeof exec }) => Promise<T>): Promise<T> {
          if (inTx) throw new Error("nested tx");
          inTx = true;
          db.exec("BEGIN");
          try {
            const out = await fn({ exec });
            inTx = false;
            db.exec("COMMIT");
            return out;
          } catch (err) {
            inTx = false;
            db.exec("ROLLBACK");
            throw err;
          }
        },
      };
    },
  };
  return { db, data };
}

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const iso = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();

const none = async () => [];
const ME = { filerLogin: async () => "nwf-bot" };

test("parseMergeTreeConflicts reads the conflicted paths after the tree OID", () => {
  assertEquals(parseMergeTreeConflicts("abc123\0app/service.ts\0openapi.yaml\0app/service.ts\0\0"), ["app/service.ts", "openapi.yaml"]);
  assertEquals(parseMergeTreeConflicts("abc123\0"), []);
  assertEquals(parseMergeTreeConflicts("abc123\0dist/a.js\0src/b.ts\0dist/a.js\0\0msg\0"), ["dist/a.js", "src/b.ts"]);
  assertEquals(parseMergeTreeConflicts("abc\0gen/é.js\0a\nb.txt\0\0"), ["gen/é.js", "a\nb.txt"]);
  // -z output is verbatim: no C-quoting, no trimming of whitespace-bearing or non-ASCII paths.
  assertEquals(parseMergeTreeConflicts("abc123\0 a b\té.ts \0line\nbreak\0"), [" a b\té.ts ", "line\nbreak"]);
});

test("parseHotspotThreshold: integer, 0 disables, malformed falls back to 5", () => {
  assertEquals(parseHotspotThreshold("3"), 3);
  assertEquals(parseHotspotThreshold("0"), 0);
  assertEquals(parseHotspotThreshold("lots"), 5);
  assertEquals(parseHotspotThreshold("-1"), 5);
});

test("the base ref is resolved lazily, only on a first observation of a head (PR 1506 review)", async () => {
  const { data } = store();
  let resolves = 0;
  const baseRef = async () => {
    resolves++;
    return "main";
  };
  const obs = { repo: "o/r", prNumber: 9, headSha: "h1", baseRef };
  assertEquals(await recordConflictObservation(data, obs, async () => ["a.ts"], iso(0)), true);
  assertEquals(await recordConflictObservation(data, obs, async () => ["a.ts"], iso(0)), false);
  assertEquals(resolves, 1);
});

test("an episode is recorded once per head, with its files; a new head is a new episode", async () => {
  const { data } = store();
  let reads = 0;
  const readFiles = async () => {
    reads++;
    return ["app/service.ts", "openapi.yaml"];
  };
  const obs = { repo: "o/r", prNumber: 7, headSha: "h1", baseRef: "main" };
  assertEquals(await recordConflictObservation(data, obs, readFiles, iso(0)), true);
  assertEquals(await recordConflictObservation(data, obs, readFiles, iso(0)), false);
  assertEquals(reads, 1);
  assertEquals(await recordConflictObservation(data, { ...obs, headSha: "h2" }, readFiles, iso(0)), true);
  const ranked = rankHotspots(data, { nowMs: NOW });
  assertEquals(
    ranked.map((h) => [h.file, h.conflicts, h.prs]),
    [
      ["app/service.ts", 2, [7]],
      ["openapi.yaml", 2, [7]],
    ],
  );
});

test("an unreadable file list still records the episode, without files", async () => {
  const { db, data } = store();
  assertEquals(await recordConflictObservation(data, { repo: "o/r", prNumber: 1, headSha: "h", baseRef: "main" }, async () => null), true);
  assertEquals(Number(db.prepare("SELECT file_count FROM merge_conflicts").get()?.file_count), 0);
  assertEquals(rankHotspots(data, { nowMs: NOW }), []);
});

test("a failed file-row write rolls back the episode, so a later observation retries it", async () => {
  const { db, data } = store();
  const obs = { repo: "o/r", prNumber: 3, headSha: "h", baseRef: "main" };
  db.exec(
    "CREATE TRIGGER boom BEFORE INSERT ON merge_conflict_files WHEN NEW.file = 'bad.ts' BEGIN SELECT RAISE(ABORT, 'boom'); END",
  );
  assertEquals(await recordConflictObservation(data, obs, async () => ["ok.ts", "bad.ts"], iso(0)), false);
  assertEquals(Number(db.prepare("SELECT COUNT(*) AS n FROM merge_conflicts").get()?.n), 0);
  assertEquals(Number(db.prepare("SELECT COUNT(*) AS n FROM merge_conflict_files").get()?.n), 0);
  db.exec("DROP TRIGGER boom");
  assertEquals(await recordConflictObservation(data, obs, async () => ["ok.ts", "bad.ts"], iso(0)), true);
  assertEquals(Number(db.prepare("SELECT COUNT(*) AS n FROM merge_conflict_files").get()?.n), 2);
});

test("ranking counts only the last 7 days, most conflicts first, with the PRs delayed", async () => {
  const { data } = store();
  const rec = (pr: number, head: string, files: string[], daysAgo: number, repo = "o/r") =>
    recordConflictObservation(data, { repo, prNumber: pr, headSha: head, baseRef: "main" }, async () => files, iso(daysAgo));
  await rec(1, "a", ["big.ts"], 1);
  await rec(2, "b", ["big.ts", "small.ts"], 2);
  await rec(3, "c", ["big.ts"], 3);
  await rec(4, "d", ["small.ts"], 10); // outside the window
  await rec(5, "e", ["big.ts"], 1, "o/other");
  const ranked = rankHotspots(data, { nowMs: NOW });
  assertEquals(
    ranked.map((h) => [h.repo, h.file, h.conflicts, h.prs]),
    [
      ["o/r", "big.ts", 3, [1, 2, 3]],
      ["o/other", "big.ts", 1, [5]],
      ["o/r", "small.ts", 1, [2]],
    ],
  );
  assertEquals(
    rankHotspots(data, { nowMs: NOW, repo: "o/other" }).map((h) => h.file),
    ["big.ts"],
  );
  assertEquals(rankHotspots(data, { nowMs: NOW, limit: 1 }).length, 1);
});

test("the read-model view groups per file over the window and carries the split issue", async () => {
  const { db, data } = store();
  const now = Date.now();
  const at = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString();
  await recordConflictObservation(data, { repo: "o/r", prNumber: 1, headSha: "a", baseRef: "main" }, async () => ["x.ts"], at(1));
  await recordConflictObservation(data, { repo: "o/r", prNumber: 2, headSha: "b", baseRef: "main" }, async () => ["x.ts"], at(2));
  await recordConflictObservation(data, { repo: "o/r", prNumber: 3, headSha: "c", baseRef: "main" }, async () => ["x.ts"], at(9));
  db.prepare("INSERT INTO conflict_hotspot_issues (repo, file, issue_number, issue_url, conflicts, filed_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    "o/r",
    "x.ts",
    42,
    "https://github.com/o/r/issues/42",
    2,
    at(0),
  );
  const rows = db.prepare("SELECT hotspot_key, conflicts, pr_count, split_issue_number, split_issue_url FROM conflict_hotspots__read_model").all();
  assertEquals(JSON.parse(JSON.stringify(rows)), [
    { hotspot_key: "o/r:x.ts", conflicts: 2, pr_count: 2, split_issue_number: 42, split_issue_url: "https://github.com/o/r/issues/42" },
  ]);
});

test("a file crossing the threshold gets ONE split issue with the evidence; below it, none", async () => {
  const { data } = store();
  for (const [pr, files] of [
    [1, ["hot.ts", "warm.ts"]],
    [2, ["hot.ts"]],
    [3, ["hot.ts"]],
  ] as const) {
    await recordConflictObservation(data, { repo: "o/r", prNumber: pr, headSha: `h${pr}`, baseRef: "main" }, async () => [...files], iso(1));
  }
  const created: Array<{ repo: string; title: string; body: string }> = [];
  const create = async (repo: string, title: string, body: string) => {
    created.push({ repo, title, body });
    return { number: 100 + created.length, url: `https://github.com/${repo}/issues/${100 + created.length}` };
  };
  assertEquals(await fileHotspotIssues(data, create, none, { nowMs: NOW, threshold: 3, ...ME }), ["o/r:hot.ts"]);
  assertEquals(await fileHotspotIssues(data, create, none, { nowMs: NOW, threshold: 3, ...ME }), []);
  assertEquals(created.length, 1);
  assertEquals(created[0].repo, "o/r");
  assertEquals(created[0].title.includes("hot.ts"), true);
  for (const n of ["#1", "#2", "#3"]) assertEquals(created[0].body.includes(n), true);
  assertEquals(rankHotspots(data, { nowMs: NOW })[0].splitIssueUrl, "https://github.com/o/r/issues/101");
});

test("a failed issue create keeps its claim; a stale claim is reconciled by marker, never blindly re-filed", async () => {
  const { data } = store();
  for (const pr of [1, 2]) {
    await recordConflictObservation(data, { repo: "o/r", prNumber: pr, headSha: `h${pr}`, baseRef: "main" }, async () => ["hot.ts"], iso(1));
  }
  let calls = 0;
  const bodies: string[] = [];
  const flaky = async (_r: string, _t: string, body: string) => {
    calls++;
    bodies.push(body);
    if (calls === 1) throw new Error("boom");
    return { number: 9, url: "https://github.com/o/r/issues/9" };
  };
  assertEquals(await fileHotspotIssues(data, flaky, none, { nowMs: NOW, threshold: 0, ...ME }), []);
  assertEquals(calls, 0);
  assertEquals(await fileHotspotIssues(data, flaky, none, { nowMs: NOW, threshold: 2, ...ME }), []);
  // Claim kept: an immediate retry does not create again (the first write may have landed).
  assertEquals(await fileHotspotIssues(data, flaky, none, { nowMs: NOW, threshold: 2, ...ME }), []);
  assertEquals(calls, 1);
  assertEquals(bodies[0].includes(hotspotIssueMarker("o/r", "hot.ts")), true);
  // Stale + search unknown → still kept.
  const later = NOW + STALE_CLAIM_MS + 1;
  const broken = async () => {
    throw new Error("search down");
  };
  assertEquals(await fileHotspotIssues(data, flaky, broken, { nowMs: later, threshold: 2, ...ME }), []);
  assertEquals(calls, 1);
  // Stale + GitHub has the issue → adopted, no duplicate created.
  const seen: string[] = [];
  const found = async (_r: string, marker: string) => {
    seen.push(marker);
    return [{ number: 7, url: "https://github.com/o/r/issues/7", author: "NWF-Bot" }];
  };
  assertEquals(await fileHotspotIssues(data, flaky, found, { nowMs: later, threshold: 2, ...ME }), []);
  assertEquals(calls, 1);
  assertEquals(seen, [hotspotIssueMarker("o/r", "hot.ts")]);
  assertEquals(rankHotspots(data, { nowMs: later })[0].splitIssueUrl, "https://github.com/o/r/issues/7");
});

test("a stale claim GitHub confirms was never filed is released and re-filed", async () => {
  const { data } = store();
  for (const pr of [1, 2]) {
    await recordConflictObservation(data, { repo: "o/r", prNumber: pr, headSha: `h${pr}`, baseRef: "main" }, async () => ["hot.ts"], iso(1));
  }
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) throw new Error("boom");
    return { number: 9, url: "https://github.com/o/r/issues/9" };
  };
  assertEquals(await fileHotspotIssues(data, flaky, none, { nowMs: NOW, threshold: 2, ...ME }), []);
  assertEquals(await fileHotspotIssues(data, flaky, none, { nowMs: NOW + STALE_CLAIM_MS + 1, threshold: 2, ...ME }), ["o/r:hot.ts"]);
  assertEquals(calls, 2);
});

test("a stale claim never adopts a foreign-authored marker issue; it is released and re-filed (provenance)", async () => {
  const { data } = store();
  for (const pr of [1, 2]) {
    await recordConflictObservation(data, { repo: "o/r", prNumber: pr, headSha: `h${pr}`, baseRef: "main" }, async () => ["hot.ts"], iso(1));
  }
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) throw new Error("boom");
    return { number: 9, url: "https://github.com/o/r/issues/9" };
  };
  const foreign = async () => [
    { number: 66, url: "https://github.com/o/r/issues/66", author: "mallory" },
    { number: 67, url: "https://github.com/o/r/issues/67", author: null },
  ];
  const later = NOW + STALE_CLAIM_MS + 1;
  assertEquals(await fileHotspotIssues(data, flaky, foreign, { nowMs: NOW, threshold: 2, ...ME }), []);
  // Filer identity unknown → the claim is kept (never risk a duplicate), nothing adopted.
  const unknownMe = { filerLogin: async () => { throw new Error("no viewer"); } };
  assertEquals(await fileHotspotIssues(data, flaky, foreign, { nowMs: later, threshold: 2, ...unknownMe }), []);
  assertEquals(calls, 1);
  assertEquals(rankHotspots(data, { nowMs: later })[0].splitIssueUrl, null);
  // Known filer: foreign issues are ignored, the claim is released and the real issue is filed.
  assertEquals(await fileHotspotIssues(data, flaky, foreign, { nowMs: later, threshold: 2, ...ME }), ["o/r:hot.ts"]);
  assertEquals(calls, 2);
  assertEquals(rankHotspots(data, { nowMs: later })[0].splitIssueUrl, "https://github.com/o/r/issues/9");
});

test("the files reader is asked for the exact observed head", async () => {
  const { data } = store();
  const asked: string[] = [];
  await recordConflictObservation(
    data,
    { repo: "o/r", prNumber: 1, headSha: "abc", baseRef: "main" },
    async (_r, _n, _b, sha) => {
      asked.push(sha);
      return ["x.ts"];
    },
    iso(0),
  );
  assertEquals(asked, ["abc"]);
});

test("splitIssueText names the file, the count and the threshold", () => {
  const { title, body } = splitIssueText(
    { repo: "o/r", file: "app/service.ts", conflicts: 6, prs: [3, 4], lastConflictAt: iso(0), splitIssueUrl: null },
    5,
  );
  assertEquals(title, "refactor: split app/service.ts along its natural seams (merge-conflict hot spot)");
  assertEquals(body.includes("**6** merge-loop rebase conflicts in the last 7 days (threshold: 5)"), true);
});

test("splitIssueText bounds the title and body to GitHub's limits (PR #1506 closer look)", () => {
  const longFile = `${"d/".repeat(200)}tail.ts`;
  assertEquals(longFile.length >= 400, true);
  const long = splitIssueText({ repo: "o/r", file: longFile, conflicts: 6, prs: [1], lastConflictAt: iso(0), splitIssueUrl: null }, 5);
  assertEquals(long.title.length <= 256, true, String(long.title.length));
  assertEquals(long.title.includes("…"), true);
  assertEquals(long.body.includes(`\`${longFile}\``), true);

  const prs = Array.from({ length: 20000 }, (_, i) => i + 1);
  const many = splitIssueText({ repo: "o/r", file: "app/service.ts", conflicts: 20000, prs, lastConflictAt: iso(0), splitIssueUrl: null }, 5);
  assertEquals(many.body.length < 65536, true, String(many.body.length));
  assertEquals(many.body.endsWith(hotspotIssueMarker("o/r", "app/service.ts")), true);
  assertEquals(many.body.includes("…and 19800 more"), true);
});

test("safeRef accepts every valid Git branch name and refuses unsafe ones (PR #1506)", () => {
  for (const ok of ["main", "release/1.2+hotfix", "rélease", "feat/a_b-c", "v1.0,x"]) assertEquals(safeRef(ok), true, ok);
  for (const bad of ["", "-x", "a..b", "a b", "a:b", "a~1", "a^", "a?", "a*", "a[", "a\\b", "a/", "a.", "a//b", ".a", "a/.b", "a.lock", "@", "a@{1}", "a\u0001"])
    assertEquals(safeRef(bad), false, JSON.stringify(bad));
});

test("hotspotIssueMarker is lossless: distinct paths never share a marker, and no path closes the comment", () => {
  const a = hotspotIssueMarker("o/r", "src/a-->b.ts");
  assertEquals(a === hotspotIssueMarker("o/r", "src/ab.ts"), false);
  assertEquals(hotspotIssueMarker("o/r", "x.ts:y") === hotspotIssueMarker("o/r:x.ts", "y"), false);
  assertEquals(a.slice(0, -3).includes("-->"), false);
  assertEquals(a.endsWith(" -->"), true);
  // Searchable at any path length (GitHub caps search text at 256 chars).
  assertEquals(hotspotIssueMarker("o/r", "d/".repeat(400) + "x.ts").length < 128, true);
  assertEquals(hotspotIssueMarker("o/r", "x.ts") === hotspotIssueMarker("o/r", "x.ts"), true);
});

test("filing never ranks on a concurrent recording's uncommitted (later rolled-back) conflict rows", async () => {
  const { data } = store();
  await recordConflictObservation(data, { repo: "o/r", prNumber: 1, headSha: "h1", baseRef: "main" }, async () => ["hot.ts"], iso(1));
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  // A concurrent transaction writes a second conflict row, then rolls back.
  const pending = serialTx(data.open(), async (t) => {
    await t.exec("INSERT INTO merge_conflict_files (repo, pr_number, head_sha, file, observed_at) VALUES (?, ?, ?, ?, ?)", [
      "o/r",
      2,
      "h2",
      "hot.ts",
      iso(1),
    ]);
    await gate;
    throw new Error("rollback");
  }).catch(() => null);
  let calls = 0;
  const create = async () => {
    calls++;
    return { number: 1, url: "https://github.com/o/r/issues/1" };
  };
  const filing = fileHotspotIssues(data, create, none, { nowMs: NOW, threshold: 2, ...ME });
  release();
  await pending;
  assertEquals(await filing, []);
  assertEquals(calls, 0);
});

test("cached base ref is one fixed-length component even for very long branch names (PR #1506)", () => {
  for (const b of ["main", `release/${"a".repeat(122)}`, `x/${"b".repeat(400)}`]) {
    const leaf = baseCacheRef(b).split("/").slice(3);
    assertEquals(leaf.length, 1);
    assertEquals(leaf[0].length, 64);
  }
  assertEquals(baseCacheRef("feature") === baseCacheRef("feature/x"), false);
});

test("cached base refs never collide: 'feature' and 'feature/x' both probe, in either order (PR #1506)", async () => {
  assertEquals(baseCacheRef("feature/x").split("/").length, 4);
  for (const order of [["feature", "feature/x"], ["feature/x", "feature"]]) {
    const root = mkdtempSync(join(tmpdir(), "nwf-dfref-"));
    const g = (...a: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { encoding: "utf8" }).trim();
    try {
      g("init", "--quiet", "-b", "main");
      writeFileSync(join(root, "a.txt"), "base\n");
      g("add", "."); g("commit", "--quiet", "-m", "base");
      const start = g("rev-parse", "HEAD");
      writeFileSync(join(root, "a.txt"), "pr\n");
      g("commit", "--quiet", "-am", "pr");
      const pr = g("rev-parse", "HEAD");
      g("update-ref", "refs/pull/7/head", pr);
      g("checkout", "--quiet", start);
      writeFileSync(join(root, "a.txt"), "other\n");
      g("commit", "--quiet", "-am", "base change");
      const tip = g("rev-parse", "HEAD");
      // `feature` and `feature/x` cannot coexist in the remote; recreate per probe.
      const repo = `t/dfref-${process.pid}-${order[0].length}`;
      rmSync(join(tmpdir(), "nwf-conflict-files", repo.replace("/", "__")), { recursive: true, force: true });
      for (const base of order) {
        for (const b of ["feature", "feature/x"]) if (g("for-each-ref", "--format=%(refname)", "refs/heads/") .split("\n").includes(`refs/heads/${b}`)) g("update-ref", "-d", `refs/heads/${b}`);
        g("update-ref", `refs/heads/${base}`, tip);
        assertEquals(await conflictingFilesAgainstBase(repo, 7, base, pr, "", 30_000, root), ["a.txt"]);
      }
      rmSync(join(tmpdir(), "nwf-conflict-files", repo.replace("/", "__")), { recursive: true, force: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a stale claim adopts the App bot's own issue: GraphQL viewer login matches the REST [bot] author", async () => {
  const { data } = store();
  for (const pr of [1, 2]) {
    await recordConflictObservation(data, { repo: "o/r", prNumber: pr, headSha: `h${pr}`, baseRef: "main" }, async () => ["hot.ts"], iso(1));
  }
  let calls = 0;
  const flaky = async () => {
    calls++;
    throw new Error("boom");
  };
  const own = async () => [{ number: 5, url: "https://github.com/o/r/issues/5", author: "NWF-App[bot]" }];
  const bot = { filerLogin: async () => "nwf-app" };
  assertEquals(await fileHotspotIssues(data, flaky, own, { nowMs: NOW, threshold: 2, ...bot }), []);
  const later = NOW + STALE_CLAIM_MS + 1;
  await fileHotspotIssues(data, flaky, own, { nowMs: later, threshold: 2, ...bot });
  assertEquals(calls, 1);
  assertEquals(rankHotspots(data, { nowMs: later })[0].splitIssueUrl, "https://github.com/o/r/issues/5");
});

test("a stale claim is reconciled against the ORIGINAL filer, not the account running now (no duplicate on restart)", async () => {
  const { data } = store();
  for (const pr of [1, 2]) {
    await recordConflictObservation(data, { repo: "o/r", prNumber: pr, headSha: `h${pr}`, baseRef: "main" }, async () => ["hot.ts"], iso(1));
  }
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) throw new Error("response lost");
    return { number: 9, url: "https://github.com/o/r/issues/9" };
  };
  const landed = async () => [{ number: 5, url: "https://github.com/o/r/issues/5", author: "nwf-bot" }];
  assertEquals(await fileHotspotIssues(data, flaky, landed, { nowMs: NOW, threshold: 2, ...ME }), []);
  const later = NOW + STALE_CLAIM_MS + 1;
  const other = { filerLogin: async () => "someone-else" };
  assertEquals(await fileHotspotIssues(data, flaky, landed, { nowMs: later, threshold: 2, ...other }), []);
  assertEquals(calls, 1);
  assertEquals(rankHotspots(data, { nowMs: later })[0].splitIssueUrl, "https://github.com/o/r/issues/5");
});

test("a stale claim with no recorded filer is kept, never released (unknown identity)", async () => {
  const { db, data } = store();
  for (const pr of [1, 2]) {
    await recordConflictObservation(data, { repo: "o/r", prNumber: pr, headSha: `h${pr}`, baseRef: "main" }, async () => ["hot.ts"], iso(1));
  }
  db.prepare("INSERT INTO conflict_hotspot_issues (repo, file, issue_number, issue_url, conflicts, filer, filed_at) VALUES ('o/r', 'hot.ts', NULL, NULL, 2, NULL, ?)").run(iso(1));
  let calls = 0;
  const create = async () => {
    calls++;
    return { number: 9, url: "https://github.com/o/r/issues/9" };
  };
  assertEquals(await fileHotspotIssues(data, create, none, { nowMs: NOW + STALE_CLAIM_MS + 1, threshold: 2, ...ME }), []);
  assertEquals(calls, 0);
  assertEquals((db.prepare("SELECT COUNT(*) AS n FROM conflict_hotspot_issues").get() as { n: number }).n, 1);
});

test("the filer identity is resolved only when a new claim is needed (PR 1506 review)", async () => {
  const { data } = store();
  let lookups = 0;
  const counted = { filerLogin: async () => { lookups++; return "nwf-bot"; } };
  const create = async () => ({ number: 5, url: "https://github.com/o/r/issues/5" });
  // Empty DB: no lookup.
  assertEquals(await fileHotspotIssues(data, create, none, { nowMs: NOW, threshold: 2, ...counted }), []);
  assertEquals(lookups, 0);
  // Below threshold: no lookup.
  await recordConflictObservation(data, { repo: "o/r", prNumber: 1, headSha: "a", baseRef: "main" }, async () => ["hot.ts"], iso(1));
  assertEquals(await fileHotspotIssues(data, create, none, { nowMs: NOW, threshold: 2, ...counted }), []);
  assertEquals(lookups, 0);
  // Crosses threshold: one lookup, filed.
  await recordConflictObservation(data, { repo: "o/r", prNumber: 2, headSha: "b", baseRef: "main" }, async () => ["hot.ts"], iso(1));
  assertEquals(await fileHotspotIssues(data, create, none, { nowMs: NOW, threshold: 2, ...counted }), ["o/r:hot.ts"]);
  assertEquals(lookups, 1);
  // Already filed: no further lookup.
  assertEquals(await fileHotspotIssues(data, create, none, { nowMs: NOW, threshold: 2, ...counted }), []);
  assertEquals(lookups, 1);
});
