// Issue #1279: readiness-first overlap leaders, real-collision check, ignored globs, head-of-line cap.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DataLayer } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { parseMergeProtocol } from "./mergeProtocol.ts";
import { authEnv, gitignoreDirs, isAuthFailure, mergeTreeClean, mergeTreeVerdict, prHeadsMergeCleanly } from "./mergeTreeCheck.ts";
import { DEFAULT_OVERLAP_POLICY, globToRegExp, parseOverlapPolicy } from "./overlapPolicy.ts";
import {
  detectPrOverlaps,
  type OverlapIo,
  overlapEdgeAction,
  planOverlaps,
  readOverlapsByPr,
  renderOverlapSection,
  significantFiles,
  stripOverlapBody,
  stripOverlapSection,
} from "./prOverlap.ts";
import { reconcileOverlapLeaders, retireOverlapPairEdges } from "./overlapOrdering.ts";

const policy = DEFAULT_OVERLAP_POLICY;
const NOW = Date.parse("2026-12-16T05:00:00Z");

// ── pure rules ──────────────────────────────────────────────────────────────────────────────────

test("the cap never reorders: readiness ordering is reevaluateOverlapOrdering's (#1397)", () => {
  assertEquals(overlapEdgeAction({ status: "waiting_deps" }, { status: "waiting_review", round: 2 }, policy, NOW), "keep");
  assertEquals(overlapEdgeAction({ status: "waiting_deps" }, { status: "converging", round: 1 }, policy, NOW), "keep");
  // A follower still in review is never released.
  assertEquals(overlapEdgeAction({ status: "waiting_review" }, { status: "converging", round: 1 }, policy, NOW), "keep");
  // A leader that is in the merge stage itself keeps the lead (no ping-pong between two ready PRs).
  for (const s of ["waiting_deps", "waiting_merge", "waiting_lane", "queued", "merging"])
    assertEquals(overlapEdgeAction({ status: "waiting_deps" }, { status: s, round: 2 }, policy, NOW), "keep");
});

test("head-of-line cap also bounds a merge-stage leader (never reordered), unless it is already landing", () => {
  for (const s of ["waiting_deps", "waiting_merge", "waiting_lane"])
    assertEquals(overlapEdgeAction({ status: "waiting_deps" }, { status: s, round: 7 }, policy, NOW), "release");
  for (const s of ["queued", "merging"])
    assertEquals(overlapEdgeAction({ status: "waiting_deps" }, { status: s, round: 9 }, policy, NOW), "keep");
});

test("head-of-line cap: release after N rounds or M minutes of escalation", () => {
  const f = { status: "waiting_deps" };
  assertEquals(overlapEdgeAction(f, { status: "waiting_review", round: 4 }, policy, NOW), "keep");
  assertEquals(overlapEdgeAction(f, { status: "waiting_review", round: 5 }, policy, NOW), "release");
  const esc = (min: number) => new Date(NOW - min * 60_000).toISOString();
  assertEquals(overlapEdgeAction(f, { status: "escalated", round: 1, escalatedSince: esc(10) }, policy, NOW), "keep");
  assertEquals(overlapEdgeAction(f, { status: "escalated", round: 1, escalatedSince: esc(31) }, policy, NOW), "release");
  // Per-repo settings.
  const custom = { maxLeaderRounds: 1, maxLeaderEscalatedMinutes: 5 };
  assertEquals(overlapEdgeAction(f, { status: "waiting_review", round: 2 }, custom, NOW), "release");
  assertEquals(overlapEdgeAction(f, { status: "escalated", round: 1, escalatedSince: esc(6) }, custom, NOW), "release");
});

test("ignored globs: tests, Markdown and docs never count; custom globs replace the defaults", () => {
  assertEquals(
    significantFiles(["src/a.ts", "tests/scenarios/deploy/deploy-local.md", "docs/api.html", "src/a.test.ts", "README.md", "package-lock.json"]),
    ["src/a.ts"],
  );
  assertEquals(significantFiles(["src/a.ts", "tests/x.ts", "gen/out.ts"], ["gen/**"]), ["src/a.ts", "tests/x.ts"]);
  // Lockfiles stay ignored even under custom globs.
  assertEquals(significantFiles(["yarn.lock", "src/a.ts"], []), ["src/a.ts"]);
  assert(globToRegExp("**/*.md").test("a/b/c.md"));
  assert(globToRegExp("**/*.md").test("c.md"));
  assert(!globToRegExp("src/*.ts").test("src/a/b.ts"));
});

test("per-repo overlap policy parses from the merge-protocol descriptor, defaulting invalid fields", () => {
  const p = parseMergeProtocol({ overlap: { ignore: ["gen/**"], maxLeaderRounds: 2, maxLeaderEscalatedMinutes: "x" } });
  assertEquals(p.overlap, { ignore: ["gen/**"], maxLeaderRounds: 2, maxLeaderEscalatedMinutes: 30, serialize: false, minSharedFiles: 1 });
  assertEquals(parseOverlapPolicy({ serialize: true, minSharedFiles: 3 }).serialize, true);
  assertEquals(parseOverlapPolicy({ serialize: true, minSharedFiles: 3 }).minSharedFiles, 3);
  assertEquals(parseOverlapPolicy({ serialize: "yes", minSharedFiles: 0 }), DEFAULT_OVERLAP_POLICY);
  assertEquals(parseMergeProtocol({}).overlap, undefined);
  assertEquals(parseOverlapPolicy(null), DEFAULT_OVERLAP_POLICY);
});

const A = { prKey: "o/r#1", repo: "o/r", number: 1, status: "waiting_review", createdAt: "2026-11-30T00:00:00Z" };
const B = { prKey: "o/r#2", repo: "o/r", number: 2, status: "converging", createdAt: "2026-11-30T01:00:00Z" };

test("real-collision check: no edge when the heads merge cleanly (informational), an edge when they conflict", () => {
  const files = new Map([
    [A.prKey, ["src/x.ts"]],
    [B.prKey, ["src/x.ts"]],
  ]);
  const clean = planOverlaps(B, [A], files, new Set(), () => false, { serialize: true, cleanPairs: new Set(["o/r#1|o/r#2"]) });
  assertEquals(clean.map((o) => o.relation), ["informational", "informational"]);
  const conflict = planOverlaps(B, [A], files, new Set(), () => false, { serialize: true, cleanPairs: new Set() });
  assertEquals(conflict.map((o) => `${o.prKey}:${o.relation}`), ["o/r#2:waits-on", "o/r#1:leads"]);
});

function detectIo(clean: boolean | null, added: string[], informational: string[]): OverlapIo {
  return {
    // The opt-in ordering (issue #1496: off by default).
    policy: async () => ({ ...DEFAULT_OVERLAP_POLICY, serialize: true }),
    fetchFiles: async () => ["src/profiles.ts"],
    fetchBody: async () => "",
    updateBody: async () => {},
    addDependency: async (p, d) => {
      added.push(`${p}->${d}`);
      return true;
    },
    mergesCleanly: async () => clean,
    recordInformational: async (rows) => {
      informational.push(...rows.map((r) => `${r.prKey}~${r.other}`));
    },
  };
}

test("detectPrOverlaps: clean merge-tree → informational only; conflict or unknown → today's edge", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  for (const [verdict, edge] of [
    [true, false],
    [false, true],
    [null, true],
  ] as const) {
    const added: string[] = [];
    const info: string[] = [];
    await detectPrOverlaps(data, B, [A], new Set(), "", detectIo(verdict, added, info));
    assertEquals(added.length > 0, edge, `verdict ${verdict}`);
    assertEquals(info.length > 0, !edge, `verdict ${verdict}`);
  }
});

test("detectPrOverlaps: merge-tree checks share ONE budget across peers (never-settling check)", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  const peers = [2, 3, 4, 5].map((n) => ({ ...A, prKey: `o/r#${n}`, number: n }));
  const self = { ...B, prKey: "o/r#9", number: 9 };
  const added: string[] = [];
  let calls = 0;
  // Fake clock + fake deadline (#1599): no wall-clock timing, so the outcome can't vary under load.
  let clock = 1_000;
  const deadlines: number[] = [];
  const io: OverlapIo = {
    ...detectIo(null, added, []),
    mergesCleanly: () => {
      calls++;
      return new Promise<never>(() => {});
    },
    mergeTreeBudgetMs: 150,
    now: () => clock,
    raceDeadline: (_p, ms, label) => {
      deadlines.push(ms);
      clock += ms; // the never-settling check consumes its whole remaining budget, then expires
      return Promise.reject(new Error(`${label} timed out after ${ms}ms`));
    },
  };
  await detectPrOverlaps(data, self, peers, new Set(), "", io);
  assertEquals(deadlines, [150], "the first check is bounded by the full shared budget");
  assertEquals(calls, 1, "later peers skip once the shared budget is spent");
  assertEquals(added.length, 4, "every peer falls back to the file rule");
});

test("detectPrOverlaps: a timed-out check spends the budget even if the wall clock lags the timer", async () => {
  // A setTimeout can fire before Date.now() reaches the deadline; freeze the clock to model that skew
  // deterministically. The expired check must still end the merge-tree loop.
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  const peers = [2, 3, 4].map((n) => ({ ...A, prKey: `o/r#${n}`, number: n }));
  const self = { ...B, prKey: "o/r#9", number: 9 };
  const added: string[] = [];
  let calls = 0;
  const io: OverlapIo = {
    ...detectIo(null, added, []),
    mergesCleanly: () => {
      calls++;
      return new Promise<never>(() => {});
    },
    mergeTreeBudgetMs: 20,
  };
  const realNow = Date.now;
  const frozen = realNow();
  Date.now = () => frozen;
  try {
    await detectPrOverlaps(data, self, peers, new Set(), "", io);
  } finally {
    Date.now = realNow;
  }
  assertEquals(calls, 1, "an expired check ends the shared budget");
  assertEquals(added.length, 3, "every peer falls back to the file rule");
});

test("authEnv: the token rides the environment as GitHub Basic auth, never argv (#1427)", () => {
  const env = authEnv("s3cret", {});
  assertEquals(env.GIT_CONFIG_COUNT, "3");
  assertEquals(env.GIT_CONFIG_KEY_0, "credential.helper");
  assertEquals(env.GIT_CONFIG_VALUE_0, "");
  // An empty extraHeader resets the multi-valued list, dropping an inherited Authorization header.
  assertEquals(env.GIT_CONFIG_KEY_1, "http.https://github.com/.extraHeader");
  assertEquals(env.GIT_CONFIG_VALUE_1, "");
  assertEquals(env.GIT_CONFIG_KEY_2, "http.https://github.com/.extraHeader");
  assertEquals(env.GIT_CONFIG_VALUE_2, `Authorization: Basic ${Buffer.from("x-access-token:s3cret").toString("base64")}`);
  assertEquals(authEnv("", {}).GIT_CONFIG_COUNT, undefined);
  // Pre-existing env config entries are preserved, not clobbered.
  const kept = authEnv("s3cret", {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
    GIT_CONFIG_VALUE_0: "Authorization: Bearer stale",
  });
  assertEquals(
    [kept.GIT_CONFIG_COUNT, kept.GIT_CONFIG_VALUE_0, kept.GIT_CONFIG_KEY_2, kept.GIT_CONFIG_VALUE_2, kept.GIT_CONFIG_KEY_3],
    ["4", "Authorization: Bearer stale", "http.https://github.com/.extraHeader", "", "http.https://github.com/.extraHeader"],
  );
});

test("gitignoreDirs lists the .gitignore dirs of conflicted paths (#1427)", () => {
  assertEquals(gitignoreDirs(["a/b/c.txt", "d.txt"]).sort(), ["", "a", "a/b"]);
});

test("mergeTreeClean: a conflict confined to gitignored files is not a real collision (#1427)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-mt-ign-"));
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir });
  const branch = (name: string, files: Record<string, string>) => {
    g("checkout", "-q", "main");
    g("checkout", "-qb", name);
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), c);
    }
    g("add", "-f", ".");
    g("commit", "-qm", name);
  };
  try {
    g("init", "-q", "-b", "main");
    mkdirSync(join(dir, "gen"));
    writeFileSync(join(dir, ".gitignore"), "*.lock\n");
    writeFileSync(join(dir, "gen", ".gitignore"), "out.txt\n");
    writeFileSync(join(dir, "x.lock"), "a\n");
    writeFileSync(join(dir, "gen", "out.txt"), "a\n");
    writeFileSync(join(dir, "src.txt"), "a\n");
    g("add", "-f", ".");
    g("commit", "-qm", "base");
    branch("p", { "x.lock": "p\n", "gen/out.txt": "p\n" });
    branch("q", { "x.lock": "q\n", "gen/out.txt": "q\n" });
    branch("r", { "x.lock": "r\n", "src.txt": "r\n" });
    branch("s", { "src.txt": "s\n" });
    branch("u", { "gen/é.lock": "u\n" });
    branch("v", { "gen/é.lock": "v\n" });
    // w un-ignores x.lock: the conflict is real from either side (ignored at BOTH heads is required).
    branch("w", { "x.lock": "w\n", ".gitignore": "\n" });
    // p+q conflict only on ignored files → clean; p+r conflict on x.lock (ignored) but r+s on src.txt → real.
    assertEquals(
      await Promise.all([
        mergeTreeClean(dir, "p", "q"),
        mergeTreeClean(dir, "r", "s"),
        mergeTreeClean(dir, "p", "r"),
        mergeTreeClean(dir, "u", "v"),
        mergeTreeClean(dir, "p", "w"),
        mergeTreeClean(dir, "w", "p"),
      ]),
      [true, false, true, true, false, false],
    );
    // info/exclude matching a source conflict must NOT waive it (only committed rules count).
    writeFileSync(join(dir, ".git", "info", "exclude"), "src.txt\n");
    assertEquals(await mergeTreeClean(dir, "r", "s"), false);
    // A symlinked .gitignore is never read by Git: its link target must not become ignore rules.
    for (const n of ["l1", "l2"]) {
      g("checkout", "-q", "main");
      g("checkout", "-qb", n);
      mkdirSync(join(dir, "ln"), { recursive: true });
      symlinkSync("t.txt", join(dir, "ln", ".gitignore"));
      writeFileSync(join(dir, "ln", "t.txt"), `${n}\n`);
      g("add", "-f", ".");
      g("commit", "-qm", n);
    }
    assertEquals(await mergeTreeClean(dir, "l1", "l2"), false, "symlinked .gitignore fails closed");
    // An unreadable nested .gitignore (missing blob) that would un-ignore a file keeps the conflict.
    branch("k1", { "sub/keep.lock": "k1\n", "sub/.gitignore": "!keep.lock\n# k\n" });
    branch("k2", { "sub/keep.lock": "k2\n", "sub/.gitignore": "!keep.lock\n# k\n" });
    assertEquals(await mergeTreeClean(dir, "k1", "k2"), false, "un-ignored at both heads");
    const oid = execFileSync("git", ["rev-parse", "k1:sub/.gitignore"], { cwd: dir }).toString().trim();
    rmSync(join(dir, ".git", "objects", oid.slice(0, 2), oid.slice(2)), { force: true });
    assertEquals(await mergeTreeClean(dir, "k1", "k2"), false, "unreadable rules fail closed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the 2026-11-30 case (overlapping source files with conflicting designs) still serialises", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  const added: string[] = [];
  await detectPrOverlaps(data, B, [A], new Set(), "", detectIo(false, added, []));
  assertEquals(added, ["o/r#2->o/r#1"]);
});

test("mergeTreeClean: git merge-tree reports a clean merge and a conflict", async () => {
  assertEquals(mergeTreeVerdict(0), true);
  assertEquals(mergeTreeVerdict(1), false);
  assertEquals(mergeTreeVerdict(128), null);
  const dir = mkdtempSync(join(tmpdir(), "nwf-mt-"));
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir });
  try {
    g("init", "-q", "-b", "main");
    writeFileSync(join(dir, "f.txt"), "a\nb\nc\n");
    g("add", ".");
    g("commit", "-qm", "base");
    g("checkout", "-qb", "x");
    writeFileSync(join(dir, "f.txt"), "A\nb\nc\n");
    g("commit", "-qam", "x");
    g("checkout", "-q", "main");
    g("checkout", "-qb", "y");
    writeFileSync(join(dir, "f.txt"), "a\nb\nC\n");
    g("commit", "-qam", "y");
    g("checkout", "-q", "main");
    g("checkout", "-qb", "z");
    writeFileSync(join(dir, "f.txt"), "Z\nb\nc\n");
    g("commit", "-qam", "z");
    // Awaited before cleanup: removing the repo while git still runs would read as "unknown".
    assertEquals(await Promise.all([mergeTreeClean(dir, "x", "y"), mergeTreeClean(dir, "x", "z"), mergeTreeClean(dir, "x", "nope")]), [true, false, null]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── reconcile against real SQLite ──────────────────────────────────────────────────────────────

function realDb(prs: [string, string, number][]) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE pr_dependencies (pr_key TEXT NOT NULL, depends_on_key TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (pr_key, depends_on_key))`);
  db.exec(readFileSync(fileURLToPath(new URL("../db/migrations/170_pr_overlaps.sql", import.meta.url)), "utf8"));
  db.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, status TEXT, current_round INTEGER, updated_at TEXT, process_key TEXT)`);
  db.exec(readFileSync(fileURLToPath(new URL("../db/migrations/183_pr_waiting_deps_since.sql", import.meta.url)), "utf8"));
  db.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  for (const [k, s, r] of prs) db.prepare(`INSERT INTO pull_requests (pr_key, status, current_round, updated_at) VALUES (?, ?, ?, '2026-12-16T01:00:00Z')`).run(k, s, r);
  const q = {
    async exec(sql: string, params: unknown[] = []) {
      db.prepare(sql).run(...params.map((p) => (p ?? null) as SQLInputValue));
    },
    async query(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...params.map((p) => (p ?? null) as SQLInputValue));
    },
  };
  const data = {
    open: () => ({ ...q, tx: async (fn: (t: typeof q) => Promise<unknown>) => fn(q) }),
    table: (name: string) => ({
      all: () => q.query(`SELECT * FROM "${name}"`),
      find: (where: Record<string, unknown>) => {
        const cols = Object.keys(where);
        const sql = `SELECT * FROM "${name}"${cols.length ? ` WHERE ${cols.map((c) => `"${c}" = ?`).join(" AND ")}` : ""}`;
        return q.query(sql, Object.values(where));
      },
      get: async (key: string) => (await q.query(`SELECT * FROM "${name}" WHERE "pr_key" = ?`, [key]))[0],
    }),
  } as unknown as DataLayer;
  const edge = (from: string, to: string) => {
    db.prepare(`INSERT INTO pr_dependencies VALUES (?, ?, 't', 'overlap')`).run(from, to);
    db.prepare(`INSERT INTO pr_overlaps VALUES (?, ?, 'waits-on', '["src/x.ts"]', 't'), (?, ?, 'leads', '["src/x.ts"]', 't')`).run(from, to, to, from);
  };
  const edges = () =>
    (db.prepare(`SELECT pr_key || '->' || depends_on_key AS e FROM pr_dependencies ORDER BY 1`).all() as { e: string }[]).map((r) => r.e);
  return { data, db, edge, edges };
}

const io = { policy: async () => DEFAULT_OVERLAP_POLICY, refreshBodies: async () => undefined, nowMs: () => NOW };

test("reconcile never reverses an edge: a leader within the cap keeps its follower", async () => {
  const { data, db, edge, edges } = realDb([
    ["o/r#1", "waiting_review", 2],
    ["o/r#2", "waiting_deps", 5],
  ]);
  edge("o/r#2", "o/r#1");
  assertEquals(await reconcileOverlapLeaders(data, "o/r#2", "", io), []);
  assertEquals(edges(), ["o/r#2->o/r#1"]);
  const view = await readOverlapsByPr(data);
  assertEquals(view.get("o/r#1")?.[0].relation, "leads");
  assertEquals(view.get("o/r#2")?.[0].relation, "waits-on");
  assertEquals(view.get("o/r#2")?.[0].otherState, { status: "waiting_review", round: 2 });
  db.close();
});

test("the cap releases an over-round leader without adding any edge (no cycles)", async () => {
  const { data, db, edge, edges } = realDb([
    ["o/r#1", "waiting_review", 7],
    ["o/r#2", "waiting_deps", 1],
    ["o/r#3", "waiting_review", 1],
  ]);
  edge("o/r#2", "o/r#1");
  // #2 also (explicitly, transitively) waits on #1 via #3, so #1 -> #2 would close a cycle.
  db.exec(`INSERT INTO pr_dependencies VALUES ('o/r#2','o/r#3','t',NULL), ('o/r#3','o/r#1','t',NULL)`);
  // Leader round 7 > 4: released; no reverse edge is added.
  assertEquals(await reconcileOverlapLeaders(data, "o/r#2", "", io), [{ leader: "o/r#1", action: "release" }]);
  assertEquals(edges(), ["o/r#2->o/r#3", "o/r#3->o/r#1"]);
  assertEquals((await readOverlapsByPr(data)).get("o/r#2")?.[0].relation, "released");
  db.close();
});

test("a young leader keeps the edge", async () => {
  const { data, db, edge, edges } = realDb([
    ["o/r#1", "waiting_review", 2],
    ["o/r#2", "waiting_deps", 1],
    ["o/r#3", "waiting_review", 1],
  ]);
  edge("o/r#2", "o/r#1");
  db.exec(`INSERT INTO pr_dependencies VALUES ('o/r#2','o/r#3','t',NULL), ('o/r#3','o/r#1','t',NULL)`);
  assertEquals(await reconcileOverlapLeaders(data, "o/r#2", "", io), []);
  assert(edges().includes("o/r#2->o/r#1"));
  db.close();
});

test("an explicit dependency is never released", async () => {
  const { data, db, edges } = realDb([
    ["o/r#1", "escalated", 9],
    ["o/r#2", "waiting_deps", 1],
  ]);
  db.exec(`INSERT INTO pr_dependencies VALUES ('o/r#2','o/r#1','t',NULL)`);
  assertEquals(await reconcileOverlapLeaders(data, "o/r#2", "", io), []);
  assertEquals(edges(), ["o/r#2->o/r#1"]);
  db.close();
});

test("replay of camunda/c8ctl 2026-12-16: the shared test scenario adds no edge, and #1352 is released from #1345", async () => {
  const k = (n: number) => `camunda/c8ctl#${n}`;
  // Enrolment with today's defaults: a scenario Markdown shared by #1341 and #1345 no longer serialises.
  const files = new Map([
    [k(1341), ["src/profiles.ts", "tests/scenarios/deploy/deploy-local.md"]],
    [k(1345), ["src/cluster-errors.ts", "tests/scenarios/deploy/deploy-local.md"]],
  ]);
  const c = (n: number, status: string) => ({ prKey: k(n), status, createdAt: `2026-12-15T0${n % 10}:00:00Z` });
  assertEquals(planOverlaps(c(1345, "converging"), [c(1341, "waiting_review")], files), []);
  // The chain as recorded under the old rule: #1345 → #1341, #1352 → #1345, #1364 → #1352 …
  const { data, db, edge, edges } = realDb([
    [k(1341), "waiting_review", 2],
    [k(1345), "waiting_deps", 5],
    [k(1352), "waiting_deps", 2],
    [k(1364), "waiting_deps", 1],
    [k(1366), "waiting_deps", 1],
    [k(1368), "waiting_deps", 1],
  ]);
  edge(k(1345), k(1341));
  edge(k(1352), k(1345));
  edge(k(1364), k(1352));
  edge(k(1366), k(1364));
  edge(k(1368), k(1366));
  // The poller visits every waiting_deps PR; the followers of a merge-stage leader keep waiting.
  for (const n of [1345, 1352, 1364, 1366, 1368]) await reconcileOverlapLeaders(data, k(n), "", io);
  const after = edges();
  // The cap never reorders: swapping #1345 ahead of the not-ready #1341 is reevaluateOverlapOrdering's
  // job (#1397), so a round-2 leader keeps its follower here.
  assert(after.includes(`${k(1345)}->${k(1341)}`), "#1341 is within the cap");
  assert(!after.includes(`${k(1341)}->${k(1345)}`), "the cap adds no reverse edge");
  // #1345 is in the merge stage but had 5 rounds (> 4): the cap releases #1352 from it too.
  assert(!after.includes(`${k(1352)}->${k(1345)}`), "#1352 released from a 5-round merge-stage leader");
  // Leaders within the cap keep their followers.
  assert(after.includes(`${k(1364)}->${k(1352)}`));
  db.close();
});

test("waiting since is the waiting_deps ENTRY time, not updated_at bumped by status-less writers", async () => {
  const { data, db, edge } = realDb([
    ["o/r#1", "waiting_review", 2],
    ["o/r#2", "converging", 1],
  ]);
  edge("o/r#2", "o/r#1");
  assertEquals((await readOverlapsByPr(data)).get("o/r#2")?.[0].waitingSince, null);
  db.exec(`UPDATE pull_requests SET status = 'waiting_deps' WHERE pr_key = 'o/r#2'`);
  const since = (await readOverlapsByPr(data)).get("o/r#2")?.[0].waitingSince;
  assert(typeof since === "string" && since.length > 0, "stamped on entry");
  // An incident-mirror style write bumps updated_at only; a re-park keeps the status: neither restarts the wait.
  db.exec(`UPDATE pull_requests SET updated_at = '2099-01-01T00:00:00Z' WHERE pr_key = 'o/r#2'`);
  db.exec(`UPDATE pull_requests SET status = 'waiting_deps' WHERE pr_key = 'o/r#2'`);
  assertEquals((await readOverlapsByPr(data)).get("o/r#2")?.[0].waitingSince, since);
  db.close();
});

test("a released record reads the same from both PRs (the release is recorded on both directions)", () => {
  const a = renderOverlapSection("", [{ prKey: "o/r#2", other: "o/r#1", relation: "released", files: ["x"] }]);
  const b = renderOverlapSection("", [{ prKey: "o/r#1", other: "o/r#2", relation: "released", files: ["x"] }]);
  assert(a.includes("neither waits for the other") && b.includes("neither waits for the other"));
  assert(!a.includes("held this PR"));
});

test("PR body and status say why a PR waits: leader, its status and round, waiting since", () => {
  const body = renderOverlapSection("", [
    {
      prKey: "o/r#2",
      other: "o/r#1",
      relation: "waits-on",
      files: ["src/x.ts"],
      otherState: { status: "waiting_review", round: 3 },
      waitingSince: "2026-12-16T01:00:00Z",
    },
    { prKey: "o/r#2", other: "o/r#3", relation: "informational", files: ["src/y.ts"] },
  ]);
  assert(body.includes("(waiting_review, round 3)"));
  assert(body.includes("Waiting since 2026-12-16T01:00:00Z"));
  assert(body.includes("no merge order is enforced"));
});

test("a keep pass refreshes the PR bodies whose displayed wait changed, and only once per change", async () => {
  const { data, db, edge } = realDb([
    ["o/r#11", "waiting_merge", 2],
    ["o/r#12", "converging", 1],
  ]);
  edge("o/r#12", "o/r#11");
  const refreshed: string[][] = [];
  const io2 = { ...io, refreshBodies: async (k: string[]) => { refreshed.push([...k].sort()); return k; } };
  assertEquals(await reconcileOverlapLeaders(data, "o/r#12", "", io2), []);
  assertEquals(refreshed, [["o/r#11", "o/r#12"]], "first sight renders both");
  assertEquals(await reconcileOverlapLeaders(data, "o/r#12", "", io2), []);
  assertEquals(refreshed.length, 1, "nothing displayed changed: no refresh");
  db.exec(`UPDATE pull_requests SET status = 'waiting_deps' WHERE pr_key = 'o/r#12'`);
  assertEquals(await reconcileOverlapLeaders(data, "o/r#12", "", io2), []);
  assertEquals(refreshed[1], ["o/r#11", "o/r#12"], "the follower's status and waiting-since moved: both bodies refresh");
  db.exec(`UPDATE pull_requests SET current_round = 3 WHERE pr_key = 'o/r#11'`);
  assertEquals(await reconcileOverlapLeaders(data, "o/r#12", "", io2), []);
  assertEquals(refreshed[2], ["o/r#12"], "the leader's round moved: the follower's body refreshes");
  db.close();
});

test("#1279 review: an escalated leader without a timestamp is kept", () => {
  const f = { status: "waiting_deps" };
  assertEquals(overlapEdgeAction(f, { status: "escalated", round: 1, escalatedSince: null }, DEFAULT_OVERLAP_POLICY, NOW), "keep");
});

test("#1279 review: a status change during the policy await is revalidated in the tx (no stale release)", async () => {
  const { data, db, edge, edges } = realDb([
    ["o/r#1", "waiting_review", 7],
    ["o/r#2", "waiting_deps", 5],
  ]);
  edge("o/r#2", "o/r#1");
  const racing = {
    ...io,
    policy: async () => {
      db.exec(`UPDATE pull_requests SET status = 'queued' WHERE pr_key = 'o/r#1'`);
      return DEFAULT_OVERLAP_POLICY;
    },
  };
  assertEquals(await reconcileOverlapLeaders(data, "o/r#2", "", racing), []);
  assertEquals(edges(), ["o/r#2->o/r#1"]);
  db.close();
});

test("#1279 review: a stalled policy read is bounded and falls back to the default policy", async () => {
  const { data, db, edge } = realDb([
    ["o/r#1", "waiting_review", 7],
    ["o/r#2", "waiting_deps", 5],
  ]);
  edge("o/r#2", "o/r#1");
  const t = Date.now();
  const stalled = { ...io, policy: () => new Promise<never>(() => {}) };
  const realSetTimeout = globalThis.setTimeout;
  // Fast-forward the deadline timer so the test does not wait OVERLAP_IO_TIMEOUT_MS.
  globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as unknown as typeof setTimeout;
  try {
    assertEquals(await reconcileOverlapLeaders(data, "o/r#2", "", stalled), [{ leader: "o/r#1", action: "release" }]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert(Date.now() - t < 5_000);
  db.close();
});

test("#1279 review: a failed body refresh is not cached — the next keep pass retries it", async () => {
  const { data, db, edge } = realDb([
    ["o/r#1", "waiting_merge", 1],
    ["o/r#2", "waiting_deps", 1],
  ]);
  edge("o/r#2", "o/r#1");
  const calls: string[][] = [];
  const failing = { ...io, refreshBodies: async (k: string[]) => (calls.push([...k].sort()), []) };
  await reconcileOverlapLeaders(data, "o/r#2", "", failing);
  await reconcileOverlapLeaders(data, "o/r#2", "", failing);
  assertEquals(calls.length, 2);
  assertEquals(calls[1], calls[0]);
  db.close();
});

test("#1279 review: a current dependency edge outranks a historical released record", async () => {
  const { data, db } = realDb([
    ["o/r#1", "waiting_review", 1],
    ["o/r#2", "waiting_deps", 1],
  ]);
  db.exec(`INSERT INTO pr_overlaps VALUES ('o/r#2','o/r#1','released','["src/x.ts"]','t'), ('o/r#1','o/r#2','released','["src/x.ts"]','t')`);
  db.exec(`INSERT INTO pr_dependencies VALUES ('o/r#2','o/r#1','t',NULL)`);
  const view = await readOverlapsByPr(data);
  assertEquals(view.get("o/r#2")?.[0].relation, "waits-on");
  assertEquals(view.get("o/r#1")?.[0].relation, "leads");
  db.close();
});

test("#1279 review: the projection reads the derived status (an out-of-band cancel is not active)", async () => {
  const { data, db, edge } = realDb([
    ["o/r#1", "waiting_review", 1],
    ["o/r#2", "waiting_deps", 1],
  ]);
  edge("o/r#2", "o/r#1");
  db.exec(`DROP VIEW pull_requests__tracking`);
  db.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, CASE WHEN pr_key = 'o/r#1' THEN 'abandoned' ELSE status END AS derived_status FROM pull_requests`);
  const view = await readOverlapsByPr(data);
  assertEquals(view.get("o/r#2")?.[0].otherState?.status, "abandoned");
  db.close();
});

test("isAuthFailure: a git fetch auth/permission failure is recognised (fails closed, #1279 review)", () => {
  for (const e of [
    "fatal: Authentication failed for 'https://github.com/o/r.git/'",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found",
    "fatal: unable to access '...': The requested URL returned error: 403",
  ]) assertEquals(isAuthFailure(e), true, e);
  assertEquals(isAuthFailure("fatal: couldn't find remote ref refs/pull/9/head"), false);
});

test("a clean merge-tree result retires the pair's automatic edges (either direction), keeping explicit ones (#1279 review)", async () => {
  const { data, db, edge, edges } = realDb([
    ["o/r#1", "converging", 1],
    ["o/r#2", "waiting_deps", 1],
    ["o/r#3", "waiting_deps", 1],
  ]);
  // A former leader (#1) re-enrolls: its peer's incoming automatic edge #2 -> #1 must not survive a clean result.
  edge("o/r#2", "o/r#1");
  db.exec(`INSERT INTO pr_dependencies VALUES ('o/r#1','o/r#2','t','overlap')`);
  db.exec(`INSERT INTO pr_dependencies VALUES ('o/r#3','o/r#1','t',NULL)`);
  const rows = [
    { prKey: "o/r#1", other: "o/r#2", relation: "informational" as const, files: ["src/x.ts"] },
    { prKey: "o/r#2", other: "o/r#1", relation: "informational" as const, files: ["src/x.ts"] },
  ];
  await retireOverlapPairEdges(data, "o/r#1", "o/r#2", rows);
  assertEquals(edges(), ["o/r#3->o/r#1"]);
  assertEquals((await readOverlapsByPr(data)).get("o/r#2")?.[0].relation, "informational");
  db.close();
});

test("detectPrOverlaps routes a clean pair through retirePairEdges (once per pair), never the bare informational write", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  const retired: string[] = [];
  const info: string[] = [];
  const io: OverlapIo = { ...detectIo(true, [], info), retirePairEdges: async (a, b, rows) => void retired.push(`${a}|${b}:${rows.length}`) };
  await detectPrOverlaps(data, B, [A], new Set(), "", io);
  assertEquals(retired, ["o/r#2|o/r#1:2"]);
  assertEquals(info, []);
});

test("detectPrOverlaps retires a stale automatic edge when the pair no longer shares a significant file (#1279 review)", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  const retired: string[] = [];
  const io: OverlapIo = {
    ...detectIo(false, [], []),
    fetchFiles: async () => ["package-lock.json"],
    policy: async () => ({ ...DEFAULT_OVERLAP_POLICY, serialize: true, ignore: ["package-lock.json"] }),
    retirePairEdges: async (a, b, rows) => void retired.push(`${a}|${b}:${rows.length}`),
  };
  await detectPrOverlaps(data, A, [B], new Set([`${B.prKey}->${A.prKey}`]), "", io);
  assertEquals(retired, [`${A.prKey}|${B.prKey}:0`]);
  const none: string[] = [];
  await detectPrOverlaps(data, A, [B], new Set(), "", { ...io, retirePairEdges: async (a, b) => void none.push(`${a}|${b}`) });
  assertEquals(none, [], "no edge → nothing to retire");
});

test("detectPrOverlaps retires a stale edge the cycle-check graph filtered out (submit path, #1279 review)", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  const retired: string[] = [];
  const io: OverlapIo = {
    ...detectIo(false, [], []),
    fetchFiles: async () => ["package-lock.json"],
    policy: async () => ({ ...DEFAULT_OVERLAP_POLICY, serialize: true, ignore: ["package-lock.json"] }),
    retirePairEdges: async (a, b, rows) => void retired.push(`${a}|${b}:${rows.length}`),
    // The submit path drops self's own automatic edges from `existingDeps`; the stored set keeps them.
    storedAutomaticEdges: new Set([`${B.prKey}->${A.prKey}`]),
  };
  await detectPrOverlaps(data, A, [B], new Set(), "", io);
  assertEquals(retired, [`${A.prKey}|${B.prKey}:0`]);
});

test("retireOverlapPairEdges with no rows clears the pair's stale overlap rows (#1279 review)", async () => {
  const { data, db, edge, edges } = realDb([
    ["o/r#1", "converging", 1],
    ["o/r#2", "waiting_deps", 1],
  ]);
  edge("o/r#2", "o/r#1");
  await retireOverlapPairEdges(data, "o/r#1", "o/r#2", []);
  assertEquals(edges(), []);
  assertEquals((await readOverlapsByPr(data)).get("o/r#2") ?? [], []);
  db.close();
});

test("detectPrOverlaps aborts the merge-tree check's signal when its budget expires (#1279 review)", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  let seen: AbortSignal | undefined;
  const io: OverlapIo = {
    ...detectIo(null, [], []),
    mergesCleanly: (_r, _a, _b, _t, _ms, signal) => {
      seen = signal;
      return new Promise<never>(() => {});
    },
    mergeTreeBudgetMs: 50,
  };
  await detectPrOverlaps(data, B, [A], new Set(), "", io);
  assertEquals(seen?.aborted, true);
});

// Issue #1416: the policy descriptor and the whole-table overlap projection are read ONCE per poll
// pass, not once per waiting_deps PR.
test("a shared pass cache reads the policy and the overlap projection once across PRs", async () => {
  const { newOverlapPassCache } = await import("./overlapOrdering.ts");
  const { data, db, edge } = realDb([
    ["o/r#1", "waiting_review", 1],
    ["o/r#2", "waiting_deps", 1],
    ["o/r#3", "waiting_deps", 1],
  ]);
  edge("o/r#2", "o/r#1");
  edge("o/r#3", "o/r#1");
  let policyReads = 0;
  let projectionReads = 0;
  const pass = newOverlapPassCache();
  const counted = {
    ...io,
    pass,
    policy: async () => {
      policyReads++;
      return DEFAULT_OVERLAP_POLICY;
    },
    readProjection: async () => {
      projectionReads++;
      return readOverlapsByPr(data);
    },
  };
  assertEquals(await reconcileOverlapLeaders(data, "o/r#2", "", counted), []);
  assertEquals(await reconcileOverlapLeaders(data, "o/r#3", "", counted), []);
  assertEquals(policyReads, 1);
  assertEquals(projectionReads, 1);
  db.close();
});

test("a release invalidates the pass's projection so later PRs never render stale overlaps", async () => {
  const { newOverlapPassCache } = await import("./overlapOrdering.ts");
  const { data, db, edge } = realDb([
    ["o/r#1", "waiting_review", 9],
    ["o/r#2", "waiting_deps", 1],
  ]);
  edge("o/r#2", "o/r#1");
  let projectionReads = 0;
  const pass = newOverlapPassCache();
  pass.projection = Promise.resolve(new Map());
  const counted = {
    ...io,
    pass,
    readProjection: async () => {
      projectionReads++;
      return readOverlapsByPr(data);
    },
  };
  assertEquals(await reconcileOverlapLeaders(data, "o/r#2", "", counted), [{ leader: "o/r#1", action: "release" }]);
  assertEquals(projectionReads, 1);
  db.close();
});

test("overlap-state recovery: an unreadable remote keeps the edge, never a stale cached verdict; recovery waives an ignored-file conflict and retires it (#1332)", async () => {
  const root = mkdtempSync(join(tmpdir(), "nwf-mt-recover-"));
  const origin = join(root, "origin");
  const cacheRoot = join(root, "cache");
  mkdirSync(origin);
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: origin });
  const head = (n: number, name: string, files: Record<string, string>) => {
    g("checkout", "-q", "main");
    g("checkout", "-qB", name);
    for (const [f, c] of Object.entries(files)) writeFileSync(join(origin, f), c);
    g("add", "-f", ".");
    g("commit", "-qm", name);
    g("update-ref", `refs/pull/${n}/head`, name);
  };
  try {
    g("init", "-q", "-b", "main");
    writeFileSync(join(origin, ".gitignore"), "*.lock\n");
    writeFileSync(join(origin, "x.lock"), "base\n");
    writeFileSync(join(origin, "src.txt"), "base\n");
    g("add", "-f", ".");
    g("commit", "-qm", "base");
    // Earlier heads conflict on a SOURCE file: a successful fetch caches them.
    head(1, "old1", { "src.txt": "one\n" });
    head(2, "old2", { "src.txt": "two\n" });
    const good = { remote: origin, cacheRoot };
    const bad = { remote: join(root, "unreadable"), cacheRoot };
    assertEquals(await prHeadsMergeCleanly("o/r", 1, 2, "", 30_000, undefined, good), false);
    // The PRs are force-pushed: now they collide only on a gitignored lockfile.
    head(1, "new1", { "x.lock": "one\n" });
    head(2, "new2", { "x.lock": "two\n" });
    // Fetch fails (as for a private repo the token can't read): unknown, NOT the cached stale conflict.
    assertEquals(await prHeadsMergeCleanly("o/r", 1, 2, "", 30_000, undefined, bad), null);

    const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
    const added: string[] = [];
    const retired: string[] = [];
    const ioFor = (src: typeof good): OverlapIo => ({
      ...detectIo(null, added, []),
      mergesCleanly: (repo, a, b, token, budget, signal) => prHeadsMergeCleanly(repo, a, b, token, budget, signal, src),
      retirePairEdges: async (a, b) => void retired.push(`${a}|${b}`),
    });
    // Pass 1 (fetch failing): the file rule serialises the pair.
    await detectPrOverlaps(data, B, [A], new Set(), "", ioFor(bad));
    assertEquals(added, [`${B.prKey}->${A.prKey}`]);
    assertEquals(retired, []);
    // Pass 2 (resubmit, fetch recovered): the submit path drops self's own automatic edge from the
    // cycle graph, so the pair is re-checked; the ignored-file conflict is waived and the edge retired.
    await detectPrOverlaps(data, B, [A], new Set(), "", { ...ioFor(good), storedAutomaticEdges: new Set([`${B.prKey}->${A.prKey}`]) });
    assertEquals(added, [`${B.prKey}->${A.prKey}`], "no new edge after recovery");
    assertEquals(retired, [`${B.prKey}|${A.prKey}`]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("issue #1931: ordering off — no file lists, merge-tree, body edit or informational row on submit", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  const added: string[] = [];
  const info: string[] = [];
  const calls: string[] = [];
  const io: OverlapIo = {
    ...detectIo(false, added, info),
    policy: async () => (calls.push("policy"), DEFAULT_OVERLAP_POLICY),
    fetchFiles: async () => (calls.push("files"), ["src/profiles.ts"]),
    fetchBody: async () => (calls.push("body"), ""),
    updateBody: async () => void calls.push("update"),
    mergesCleanly: async () => (calls.push("merge-tree"), false),
  };
  const out = await detectPrOverlaps(data, B, [A], new Set(), "", io);
  assertEquals([out, added, info, calls], [[], [], [], ["policy"]]);
  // No policy seam at all → the default (off) too: still no file list.
  const { policy: _p, ...noPolicy } = io;
  calls.length = 0;
  await detectPrOverlaps(data, B, [A], new Set(), "", noPolicy);
  assertEquals([added, calls], [[], []]);
});

test("issue #1931: ordering on — peer file lists are fetched concurrently, at most 6 in flight", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  const peers = Array.from({ length: 15 }, (_, i) => ({ ...A, number: 10 + i, prKey: `o/r#${10 + i}` }));
  let inFlight = 0;
  let peak = 0;
  const io: OverlapIo = {
    ...detectIo(false, [], []),
    fetchFiles: async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return ["src/other.ts"];
    },
  };
  await detectPrOverlaps(data, B, peers, new Set(), "", io);
  assertEquals(peak, 6);
});

test("issue #1496: an opted-in repo orders only pairs sharing at least minSharedFiles", () => {
  const files = new Map([
    [A.prKey, ["src/x.ts", "src/y.ts"]],
    [B.prKey, ["src/x.ts", "src/y.ts", "src/z.ts"]],
  ]);
  const off = planOverlaps(B, [A], files, new Set(), () => false, { serialize: false });
  assertEquals(off.map((o) => o.relation), ["informational", "informational"]);
  const below = planOverlaps(B, [A], files, new Set(), () => false, { serialize: true, minSharedFiles: 3 });
  assertEquals(below.map((o) => o.relation), ["informational", "informational"]);
  const at = planOverlaps(B, [A], files, new Set(), () => false, { serialize: true, minSharedFiles: 2 });
  assertEquals(at.map((o) => `${o.prKey}:${o.relation}`), ["o/r#2:waits-on", "o/r#1:leads"]);
});

test("issue #1931: an opted-out repo retires the PR's stale automatic edges without reading files", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  const retired: string[] = [];
  let files = 0;
  const io: OverlapIo = {
    ...detectIo(false, [], []),
    policy: async () => DEFAULT_OVERLAP_POLICY,
    fetchFiles: async () => (files++, []),
    retirePairEdges: async (a, b, rows) => void retired.push(`${a}|${b}:${rows.length}`),
  };
  await detectPrOverlaps(data, B, [A], new Set([`${B.prKey}->${A.prKey}`, "o/r#7->o/r#8"]), "", io);
  assertEquals([retired, files], [["o/r#2|o/r#1:0"], 0]);
});

test("issue #1931: stripOverlapSection removes only the nwf-overlap section", () => {
  const section = renderOverlapSection("", [{ prKey: B.prKey, other: A.prKey, relation: "informational", files: ["x"] }]);
  const body = `Intro\n\n${section.trim()}\n\nOutro`;
  assertEquals(stripOverlapSection(body), "Intro\n\nOutro");
  assertEquals(stripOverlapSection("no section"), "no section");
});

test("issue #1931: body cleanup is compare-and-set — a concurrent edit is never overwritten", async () => {
  const section = renderOverlapSection("Intro", [{ prKey: B.prKey, other: A.prKey, relation: "informational", files: ["x"] }]);
  const writes: string[] = [];
  let reads = 0;
  const racing = {
    fetchBody: async () => (reads++ === 0 ? section : `${section}\nhuman edit`),
    updateBody: async (_r: string, _n: number, b: string) => void writes.push(b),
  };
  assertEquals(await stripOverlapBody(B.prKey, "", racing), false);
  assertEquals(writes, []);
  const stable = { fetchBody: async () => section, updateBody: racing.updateBody };
  assertEquals(await stripOverlapBody(B.prKey, "", stable), true);
  assertEquals(writes, ["Intro"]);
});

test("issue #1496 review: a pair below minSharedFiles never runs the merge-tree check", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  let checks = 0;
  const io: OverlapIo = {
    ...detectIo(true, [], []),
    policy: async () => ({ ...DEFAULT_OVERLAP_POLICY, serialize: true, minSharedFiles: 2 }),
    mergesCleanly: async () => (checks++, true),
  };
  await detectPrOverlaps(data, B, [A], new Set(), "", io);
  assertEquals(checks, 0);
  await detectPrOverlaps(data, B, [A], new Set(), "", { ...io, policy: async () => ({ ...DEFAULT_OVERLAP_POLICY, serialize: true }) });
  assertEquals(checks, 1);
});

test("issue #1496 review: an informational overlap never claims the pair merges cleanly", () => {
  const body = renderOverlapSection("", [{ prKey: B.prKey, other: A.prKey, relation: "informational", files: ["x"] }]);
  assertEquals(body.includes("merge cleanly"), false);
});

test("issue #1496 review: an unknown overlap policy (null / throw / timeout) mutates no overlap edge", async () => {
  const data = { table: () => ({ all: async () => [] }) } as unknown as DataLayer;
  const unknowns: OverlapIo["policy"][] = [
    async () => null,
    async () => {
      throw new Error("rate limited");
    },
    () => new Promise<never>(() => {}),
  ];
  for (const policy of unknowns) {
    const added: string[] = [];
    const info: string[] = [];
    const retired: string[] = [];
    const io: OverlapIo = {
      ...detectIo(true, added, info),
      policy,
      retirePairEdges: async (a, b) => void retired.push(`${a}|${b}`),
    };
    const out = await detectPrOverlaps(data, B, [A], new Set([`${B.prKey}->${A.prKey}`]), "", io, () => false, 20);
    assertEquals([out, added, info, retired], [[], [], [], []]);
  }
});
