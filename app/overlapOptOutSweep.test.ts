// Issue #1931: background cleanup for repos with overlap ordering OFF.
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { memDataFor } from "../test/worldDb.ts";
import { DEFAULT_OVERLAP_POLICY } from "./overlapPolicy.ts";
import { resetOverlapOptOutSweep, sweepOptedOutOverlaps } from "./overlapOrdering.ts";

const MIGRATIONS = readdirSync(new URL("../db/migrations/", import.meta.url))
  .filter((f) => f.endsWith(".sql"))
  .sort();

function seed() {
  const { data, db } = memDataFor(MIGRATIONS);
  const pr = db.prepare("INSERT INTO pull_requests (pr_key, repo, number, status, url, title, created_at, updated_at) VALUES (?, 'o/r', ?, ?, 'https://example.com', 't', 't', 't')");
  pr.run("o/r#1", 1, "waiting_review");
  pr.run("o/r#2", 2, "waiting_deps");
  pr.run("o/r#3", 3, "waiting_deps");
  const dep = db.prepare("INSERT INTO pr_dependencies (pr_key, depends_on_key, source, created_at) VALUES (?, ?, ?, 't')");
  dep.run("o/r#2", "o/r#1", "overlap");
  dep.run("o/r#3", "o/r#1", null);
  const ov = db.prepare("INSERT INTO pr_overlaps (pr_key, other_key, relation, files, created_at) VALUES (?, ?, ?, '[]', 't')");
  ov.run("o/r#1", "o/r#3", "informational");
  ov.run("o/r#3", "o/r#1", "informational");
  return { data, db };
}
const edges = (db: ReturnType<typeof seed>["db"]) =>
  db
    .prepare("SELECT pr_key, depends_on_key FROM pr_dependencies ORDER BY pr_key")
    .all()
    .map((r) => `${r.pr_key}->${r.depends_on_key}`);

test("issue #1931: switching serialize off retires automatic edges, keeps explicit ones, clears informational rows, cleans bodies once", async () => {
  resetOverlapOptOutSweep();
  const { data, db } = seed();
  const stripped: string[] = [];
  const io = { policy: async () => DEFAULT_OVERLAP_POLICY, stripBody: async (k: string) => (stripped.push(k), true) };
  const out = await sweepOptedOutOverlaps(data, "", io);
  assertEquals(out.retired, ["o/r#2->o/r#1"]);
  assertEquals(edges(db), ["o/r#3->o/r#1"]);
  assertEquals(db.prepare("SELECT COUNT(*) AS n FROM pr_overlaps").get()?.n, 0);
  assertEquals(stripped.sort(), ["o/r#1", "o/r#2", "o/r#3"]);
  // Once per PR: a second pass edits no body.
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(stripped.length, 3);
});

test("issue #1931: an unreadable or opted-in policy leaves edges, rows and bodies unchanged", async () => {
  for (const policy of [async () => null, async () => ({ ...DEFAULT_OVERLAP_POLICY, serialize: true })]) {
    resetOverlapOptOutSweep();
    const { data, db } = seed();
    const stripped: string[] = [];
    await sweepOptedOutOverlaps(data, "", { policy, stripBody: async (k) => (stripped.push(k), true) });
    assertEquals(edges(db), ["o/r#2->o/r#1", "o/r#3->o/r#1"]);
    assertEquals(db.prepare("SELECT COUNT(*) AS n FROM pr_overlaps").get()?.n, 2);
    assertEquals(stripped, []);
  }
});

test("issue #1931: submit with serialize off reads only the policy, retires the PR's automatic edges, keeps explicit ones", async () => {
  const { data, db } = seed();
  const { detectOverlapsOnSubmit } = await import("./overlapOrdering.ts");
  const { parsePr } = await import("./prParse.ts");
  const parsed = parsePr("o/r#2");
  if (!parsed) throw new Error("parse");
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched++;
    throw new Error("no network in this test");
  };
  try {
    await detectOverlapsOnSubmit(data, parsed, "t", "", async () => DEFAULT_OVERLAP_POLICY);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(fetched, 0);
  assertEquals(edges(db), ["o/r#3->o/r#1"]);
  // Unknown policy: nothing changes.
  const second = seed();
  await detectOverlapsOnSubmit(second.data, parsed, "t", "", async () => null);
  assertEquals(edges(second.db), ["o/r#2->o/r#1", "o/r#3->o/r#1"]);
});

test("issue #1931: with serialize on, overlap detection (edge commit) runs before the engine instance is created", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./prSubmit.ts", import.meta.url), "utf8");
  const detect = src.indexOf('timeStep("overlap-detection"');
  const create = src.indexOf("createInstance(", detect);
  assertEquals(detect > 0 && create > detect, true);
});

test("issue #1931 review: failed body cleanups rotate behind unattempted keys so the cap never starves the backlog", async () => {
  resetOverlapOptOutSweep();
  const { data } = seed();
  const attempts: string[][] = [];
  let pass: string[] = [];
  const io = {
    policy: async () => DEFAULT_OVERLAP_POLICY,
    cap: 1,
    stripBody: async (k: string) => (pass.push(k), k !== "o/r#1"),
  };
  for (let i = 0; i < 3; i++) {
    pass = [];
    await sweepOptedOutOverlaps(data, "", io);
    attempts.push(pass);
  }
  // #1 fails first; #2 and #3 are then attempted before #1 is retried.
  assertEquals(attempts, [["o/r#1"], ["o/r#2"], ["o/r#3"]]);
  pass = [];
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(pass, ["o/r#1"]);
});

test("issue #1931 review: off → on → off re-cleans bodies the opted-in period recreated", async () => {
  resetOverlapOptOutSweep();
  const { data } = seed();
  const stripped: string[] = [];
  let serialize = false;
  const io = {
    policy: async () => ({ ...DEFAULT_OVERLAP_POLICY, serialize }),
    stripBody: async (k: string) => (stripped.push(k), true),
  };
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(stripped.length, 3);
  serialize = true;
  await sweepOptedOutOverlaps(data, "", io);
  serialize = false;
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(stripped.length, 6);
});

test("issue #1931 review: the submit path's dependency registration queues body refreshes instead of editing bodies inline", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./prSubmit.ts", import.meta.url), "utf8");
  const start = src.indexOf("async function registerDependencies(");
  const body = src.slice(start, src.indexOf("\n}\n", start));
  assertEquals(body.includes("refreshOverlapBodies("), false);
  assertEquals(body.includes("enqueueOverlapBodyRefresh(data, touched)"), true);
});

test("issue #1931 review: enqueueOverlapBodyRefresh writes the durable refresh queue", async () => {
  const { data, db } = seed();
  const { enqueueOverlapBodyRefresh } = await import("./prOverlap.ts");
  await enqueueOverlapBodyRefresh(data, ["o/r#1", "o/r#1", "o/r#2"]);
  assertEquals(
    db.prepare("SELECT pr_key FROM overlap_body_refresh ORDER BY pr_key").all().map((r) => r.pr_key),
    ["o/r#1", "o/r#2"],
  );
});

test("issue #1931 review: a terminal run whose PR is still OPEN on GitHub is cleaned; a closed one is not touched", async () => {
  resetOverlapOptOutSweep();
  const { data, db } = seed();
  db.prepare("INSERT INTO pull_requests (pr_key, repo, number, status, url, title, created_at, updated_at) VALUES (?, 'o/r', ?, ?, 'https://example.com', 't', 't', 't')").run("o/r#4", 4, "converged");
  db.prepare("INSERT INTO pull_requests (pr_key, repo, number, status, url, title, created_at, updated_at) VALUES (?, 'o/r', ?, ?, 'https://example.com', 't', 't', 't')").run("o/r#5", 5, "abandoned");
  const stripped: string[] = [];
  const asked: string[] = [];
  const io = {
    policy: async () => DEFAULT_OVERLAP_POLICY,
    isOpen: async (k: string) => (asked.push(k), k === "o/r#4"),
    stripBody: async (k: string) => (stripped.push(k), true),
  };
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(stripped.sort(), ["o/r#1", "o/r#2", "o/r#3", "o/r#4"]);
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(asked.sort(), ["o/r#4", "o/r#5"]); // each terminal PR checked once per opted-out period
});

test("issue #1931 review: cleanup drops queued body refreshes, and a refresh that re-renders a body re-arms the cleanup", async () => {
  resetOverlapOptOutSweep();
  const { data, db } = seed();
  const { enqueueOverlapBodyRefresh, refreshOverlapBodies } = await import("./prOverlap.ts");
  await enqueueOverlapBodyRefresh(data, ["o/r#1"]);
  const stripped: string[] = [];
  const io = { policy: async () => DEFAULT_OVERLAP_POLICY, stripBody: async (k: string) => (stripped.push(k), true) };
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(db.prepare("SELECT COUNT(*) AS n FROM overlap_body_refresh").get()?.n, 0);
  // A refresh that raced in and wrote a section (from surviving explicit-dependency rows) re-arms it.
  let body = "desc";
  await refreshOverlapBodies(data, ["o/r#3"], "", {
    fetchBody: async () => body,
    updateBody: async (_r, _n, b) => {
      body = b;
    },
  });
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(stripped.filter((k) => k === "o/r#3").length, 2);
});

test("issue #1931 review: terminal probes rotate by failure history before the cap, so unknown or failing PRs never starve later ones", async () => {
  for (const failure of ["unknown-probe", "failed-strip"] as const) {
    resetOverlapOptOutSweep();
    const { data, db } = seed();
    const ins = db.prepare("INSERT INTO pull_requests (pr_key, repo, number, status, url, title, created_at, updated_at) VALUES (?, 'o/r', ?, 'converged', 'https://example.com', 't', 't', 't')");
    for (const n of [4, 5, 6]) ins.run(`o/r#${n}`, n);
    const stripped: string[] = [];
    const io = {
      policy: async () => DEFAULT_OVERLAP_POLICY,
      cap: 1,
      isOpen: async (k: string) => (failure === "unknown-probe" && k === "o/r#4" ? null : true),
      stripBody: async (k: string) => (failure === "failed-strip" && k === "o/r#4" ? false : (stripped.push(k), true)),
    };
    for (let i = 0; i < 12; i++) await sweepOptedOutOverlaps(data, "", io);
    for (const k of ["o/r#5", "o/r#6"]) assertEquals(stripped.includes(k), true, `${failure}: ${k} starved`);
  }
});

test("issue #1936: the terminal-PR probe budget is shared across opted-out repos, not per repo", async () => {
  resetOverlapOptOutSweep();
  const { data, db } = seed();
  const ins = db.prepare("INSERT INTO pull_requests (pr_key, repo, number, status, url, title, created_at, updated_at) VALUES (?, ?, ?, 'converged', 'https://example.com', 't', 't', 't')");
  for (let r = 0; r < 20; r++) for (const n of [1, 2]) ins.run(`o/r${r}#${n}`, `o/r${r}`, n);
  const asked: string[] = [];
  const io = { policy: async () => DEFAULT_OVERLAP_POLICY, cap: 5, isOpen: async (k: string) => (asked.push(k), false), stripBody: async () => true };
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(asked.length, 5);
  // Every terminal PR is still probed eventually (40 candidates, 5 per pass).
  for (let i = 0; i < 7; i++) await sweepOptedOutOverlaps(data, "", io);
  assertEquals(new Set(asked).size, 40);
  assertEquals(asked.length, 40);
});

test("issue #1936: a PR resubmitted after its opt-out acknowledgement is re-armed and cleaned again", async () => {
  resetOverlapOptOutSweep();
  const { data, db } = seed();
  db.prepare("INSERT INTO pull_requests (pr_key, repo, number, status, url, title, created_at, updated_at) VALUES ('o/r#4', 'o/r', 4, 'abandoned', 'https://example.com', 't', 't', 't')").run();
  const stripped: string[] = [];
  let open = false;
  const io = { policy: async () => DEFAULT_OVERLAP_POLICY, isOpen: async () => open, stripBody: async (k: string) => (stripped.push(k), true) };
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(stripped.includes("o/r#4"), false);
  // Resubmitted mid-period: reopened on GitHub and back in flight.
  open = true;
  db.prepare("UPDATE pull_requests SET status = 'waiting_review' WHERE pr_key IN ('o/r#4', 'o/r#1')").run();
  db.prepare("UPDATE pull_requests SET status = 'waiting_ci' WHERE pr_key = 'o/r#1'").run();
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(stripped.filter((k) => k === "o/r#4").length, 1);
  assertEquals(stripped.filter((k) => k === "o/r#1").length, 2);
});

test("issue #1936 review: a same-status replacement run (new process_key) re-arms the acknowledgement", async () => {
  resetOverlapOptOutSweep();
  const { data, db } = seed();
  db.prepare("INSERT INTO pull_requests (pr_key, repo, number, status, url, title, created_at, updated_at, process_key) VALUES ('o/r#4', 'o/r', 4, 'abandoned', 'https://example.com', 't', 't', 't', 'p1')").run();
  const stripped: string[] = [];
  let open = false;
  const io = { policy: async () => DEFAULT_OVERLAP_POLICY, isOpen: async () => open, stripBody: async (k: string) => (stripped.push(k), true) };
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(stripped.includes("o/r#4"), false);
  // Reopened and resubmitted; the replacement run also ended abandoned before the next sweep.
  open = true;
  db.prepare("UPDATE pull_requests SET process_key = 'p2' WHERE pr_key = 'o/r#4'").run();
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(stripped.filter((k) => k === "o/r#4").length, 1);
});
