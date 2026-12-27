// Issue #1221: the orphan-PR sweep surfaces open nwf PRs that no live loop owns.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { OpenPrSummary } from "./github.ts";
import { classifyOrphans, clearPrRelease, featureEscalationsOrphanStore, hasNwfMarker, heldByOthers, ORPHAN_SWEEP_LEDGER_KEY, parseLeaveAnswer, pollOrphanPrSweep, type ReleaseQuerier, resetOrphanSweepState, shouldClearReleaseOnSubmit, sqlPrReleaseStore } from "./orphanPrSweep.ts";

/** In-memory feature_escalations double (findOne/insert with exact-match where). */
function memTable() {
  const rows: Record<string, unknown>[] = [];
  return {
    rows,
    findOne: async (w: Record<string, unknown>) => rows.find((r) => Object.entries(w).every(([k, v]) => r[k] === v)),
    insert: async (r: Record<string, unknown>) => (rows.push(r), r),
  };
}

const pr = (number: number, over: Partial<OpenPrSummary> = {}): OpenPrSummary => ({
  number,
  url: `https://github.com/o/r/pull/${number}`,
  headRef: `feat/issue-${number}`,
  body: "",
  createdAt: "2026-08-01T00:00:00Z",
  assignees: [],
  ...over,
});

test("#1221 hasNwfMarker: feat/issue-* branch, agent marker, or issue-link marker", () => {
  assert.equal(hasNwfMarker({ headRef: "feat/issue-1134", body: "" }), true);
  assert.equal(hasNwfMarker({ headRef: "x", body: "hi\n<!-- nano-agent -->" }), true);
  assert.equal(hasNwfMarker({ headRef: "x", body: "<!-- nwf:pr-linked:#3 u -->" }), true);
  assert.equal(hasNwfMarker({ headRef: "human-branch", body: "a human PR" }), false);
});

test("#1221 classifyOrphans: merged-but-open and untracked are orphans; live and converged are owned", () => {
  const open = [pr(1137), pr(2), pr(3), pr(4), pr(5, { headRef: "human", body: "" })];
  const rows = [
    { pr_key: "o/r#1137", derived_status: "merged" },
    { pr_key: "o/r#2", derived_status: "converging" },
    { pr_key: "o/r#3", derived_status: "converged" },
  ];
  const got = classifyOrphans("o/r", open, rows);
  assert.deepEqual(
    got.map((o) => o.prKey),
    ["o/r#1137", "o/r#4"],
  );
  assert.match(got[0].reason, /recorded "merged" but it is still OPEN/);
});

test("#1221 pollOrphanPrSweep raises ONE escalation per distinct orphan set, throttled", async () => {
  resetOrphanSweepState();
  const created: { processDefinitionId: string; variables: Record<string, unknown> }[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine double
  const engine: any = { createInstance: async (a: any) => (created.push(a), { processInstanceKey: "1" }) };
  const rows = async () => [{ pr_key: "o/r#1137", derived_status: "merged", repo: "o/r" }];
  const table = memTable();
  const store = featureEscalationsOrphanStore(table);
  let t = 1_000;
  const deps = { listOpen: async () => [pr(1137)], now: () => t };
  const first = await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps);
  assert.equal(first?.length, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].processDefinitionId, "human-escalation");
  assert.match(String(created[0].variables.question), /https:\/\/github\.com\/o\/r\/pull\/1137/);
  assert.equal(await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps), null, "throttled within the interval");
  t += 7 * 60 * 60 * 1000;
  await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps);
  assert.equal(created.length, 1, "an unchanged orphan set is not re-escalated");
});

test("#1224 review: the escalation dedupe survives a restart and the question is readable by instance key", async () => {
  resetOrphanSweepState();
  let n = 0;
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine double
  const engine: any = { createInstance: async () => ({ processInstanceKey: String(++n) }) };
  const rows = async () => [{ pr_key: "o/r#7", derived_status: "merged", repo: "o/r" }];
  const table = memTable();
  const store = featureEscalationsOrphanStore(table);
  const deps = { listOpen: async () => [pr(7)], now: () => 1 };
  await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps);
  assert.equal(n, 1);
  const q = table.rows.find((r) => r.feature_key === "1");
  assert.match(String(q?.question), /https:\/\/github\.com\/o\/r\/pull\/7/);
  assert.ok(table.rows.some((r) => r.feature_key === ORPHAN_SWEEP_LEDGER_KEY && String(r.job_key).startsWith("o/r#7@")));
  resetOrphanSweepState(); // simulated restart: in-memory throttle gone, durable ledger remains
  await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps);
  assert.equal(n, 1, "an unchanged orphan set is not re-escalated after a restart");
});

test("#1224 review: a failed repo read escalates nothing and records no fingerprint", async () => {
  const created: unknown[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine double
  const engine: any = { createInstance: async (a: unknown) => (created.push(a), { processInstanceKey: "9" }) };
  const rows = async () => [
    { pr_key: "a/x#1", derived_status: "merged", repo: "a/x" },
    { pr_key: "b/y#2", derived_status: "merged", repo: "b/y" },
  ];
  const table = memTable();
  const store = featureEscalationsOrphanStore(table);
  for (const failing of [
    async (repo: string) => (repo === "b/y" ? Promise.reject(new Error("boom")) : [pr(1)]),
    async (repo: string) => (repo === "b/y" ? null : [pr(1)]),
  ]) {
    resetOrphanSweepState();
    assert.equal(await pollOrphanPrSweep(rows, engine, store, "", "PT24H", { listOpen: failing, now: () => 1 }), null);
  }
  assert.equal(created.length, 0);
  assert.equal(table.rows.length, 0);
});

test("#1224 review: an unresolved orphan set re-arms after the escalation SLA timed out", async () => {
  resetOrphanSweepState();
  let n = 0;
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine double
  const engine: any = { createInstance: async () => ({ processInstanceKey: String(++n) }) };
  const rows = async () => [{ pr_key: "o/r#7", derived_status: "merged", repo: "o/r" }];
  const store = featureEscalationsOrphanStore(memTable());
  const day = 24 * 60 * 60 * 1000;
  let t = 10 * day + 1;
  const deps = { listOpen: async () => [pr(7)], now: () => t };
  await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps);
  assert.equal(n, 1);
  t += 12 * 60 * 60 * 1000; // still inside the live escalation's SLA
  resetOrphanSweepState();
  await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps);
  assert.equal(n, 1, "no duplicate while the escalation can still be live");
  t += 2 * day; // the SLA timer has ended the old task
  resetOrphanSweepState();
  await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps);
  assert.equal(n, 2, "the still-unresolved set is surfaced again");
});

test("#1224 review: a PR linked only via the issue-thread nwf:pr-linked marker is swept", async () => {
  resetOrphanSweepState();
  const created: unknown[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine double
  const engine: any = { createInstance: async (a: unknown) => (created.push(a), { processInstanceKey: "1" }) };
  const human = pr(42, { headRef: "some-branch", body: "no marker" });
  const got = await pollOrphanPrSweep(async () => [], engine, featureEscalationsOrphanStore(memTable()), "", "PT24H", {
    listOpen: async () => [human],
    readLinkedPrKeys: async () => ["o/r#42"],
    now: () => 1,
  });
  assert.deepEqual(got?.map((o) => o.prKey), ["o/r#42"]);
  assert.equal(created.length, 1);
});

test("#1224 review: listOpenPrs (token) pages through ALL open PRs and passes one deadline signal", async () => {
  const { listOpenPrs } = await import("./github.ts");
  const old = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  const signals = new Set<unknown>();
  try {
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      signals.add(init?.signal);
      const page = Number(new URL(String(url)).searchParams.get("page"));
      const count = page <= 3 ? 100 : 1;
      const arr = Array.from({ length: count }, (_, i) => ({ number: page * 1000 + i, html_url: "u", head: { ref: "h" } }));
      return new Response(JSON.stringify(arr));
    }) as typeof fetch;
    const got = await listOpenPrs("o/r", "tok", { fetchImpl, timeoutMs: 5000 });
    assert.equal(got?.length, 301);
    assert.equal(signals.size, 1);
    assert.ok([...signals][0] instanceof AbortSignal);
  } finally {
    if (old === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = old;
  }
});

// ---- Issue #1379: deliberate removals are released, not orphaned ----

function releaseDb(): { db: DatabaseSync; q: ReleaseQuerier } {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE task_completions (id INTEGER PRIMARY KEY AUTOINCREMENT, process_instance_key TEXT, actor_id TEXT NOT NULL,
    variables_json TEXT NOT NULL, reverted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE feature_escalations (feature_key TEXT, question TEXT, job_key TEXT, created_at TEXT);`);
  db.exec(readFileSync(new URL("../db/migrations/211_pr_releases.sql", import.meta.url), "utf8"));
  const q: ReleaseQuerier = {
    query: async <T extends object = object>(sql: string, params: unknown[] = []) =>
      // biome-ignore lint/suspicious/noExplicitAny: node:sqlite binding params
      db.prepare(sql).all(...(params as any[])) as unknown as T[],
    // biome-ignore lint/suspicious/noExplicitAny: node:sqlite binding params
    exec: async (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as any[])),
  };
  return { db, q };
}

test("#1379 parseLeaveAnswer: leave lines by prKey or URL, ignoring other text", () => {
  assert.deepEqual(parseLeaveAnswer("leave: o/r#1\nLeave: https://github.com/o/r/pull/2, o/r#3\nresubmit o/r#4\nleave o/r#5"), ["o/r#1", "o/r#2", "o/r#3"]);
});

test("#1379 classifyOrphans: an operator-cancelled PR is not an orphan; a bare abandoned one still is", () => {
  const rows = [
    { pr_key: "o/r#1", derived_status: "abandoned", operator_cancelled: true },
    { pr_key: "o/r#2", derived_status: "abandoned" },
  ];
  assert.deepEqual(classifyOrphans("o/r", [pr(1), pr(2)], rows).map((o) => o.prKey), ["o/r#2"]);
});

test("#1379 a leave answer suppresses that PR in later windows; converge clears it", async () => {
  resetOrphanSweepState();
  const { db, q } = releaseDb();
  const created: { variables: Record<string, unknown> }[] = [];
  let n = 0;
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine double
  const engine: any = { createInstance: async (a: any) => (created.push(a), { processInstanceKey: `PI-${++n}` }) };
  const rows = async () => [
    { pr_key: "o/r#1", derived_status: "abandoned", repo: "o/r" },
    { pr_key: "o/r#2", derived_status: "abandoned", repo: "o/r" },
  ];
  const ledger = memTable();
  const store = {
    hasFingerprint: featureEscalationsOrphanStore(ledger).hasFingerprint,
    record: async (fp: string, pik: string, question: string) => {
      await featureEscalationsOrphanStore(ledger).record(fp, pik, question);
      db.prepare("INSERT INTO feature_escalations (feature_key, question, job_key, created_at) VALUES (?, ?, ?, 'now')").run(ORPHAN_SWEEP_LEDGER_KEY, pik, fp);
    },
  };
  const day = 24 * 60 * 60 * 1000;
  let t = 10 * day;
  const deps = { listOpen: async () => [pr(1), pr(2)], now: () => t, releases: sqlPrReleaseStore(q) };
  assert.deepEqual((await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps))?.map((o) => o.prKey), ["o/r#1", "o/r#2"]);
  assert.match(String(created[0].variables.question), /leave: <prKey>/);
  // The operator answers: leave o/r#1 (another tool owns it).
  db.prepare("INSERT INTO task_completions (process_instance_key, actor_id, variables_json, created_at) VALUES ('PI-1', 'op', ?, '2026-01-01T00:00:00Z')").run(
    JSON.stringify({ answer: "leave: o/r#1" }),
  );
  t += 3 * day;
  assert.deepEqual((await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps))?.map((o) => o.prKey), ["o/r#2"]);
  t += 3 * day;
  assert.deepEqual((await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps))?.map((o) => o.prKey), ["o/r#2"]);
  const rel = db.prepare("SELECT released_by, reason FROM pr_releases WHERE pr_key = 'o/r#1'").get() as Record<string, unknown>;
  assert.equal(rel.released_by, "op");
  // `nwf converge` re-enters it: the mark clears, and re-reading the same old answer never re-releases it.
  await clearPrRelease(q, "o/r#1");
  t += 3 * day;
  assert.deepEqual((await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps))?.map((o) => o.prKey), ["o/r#1", "o/r#2"]);
});

test("#1379 a reverted leave completion stops releasing the PR (audit row kept)", async () => {
  const { db, q } = releaseDb();
  const store = sqlPrReleaseStore(q);
  db.prepare("INSERT INTO task_completions (id, process_instance_key, actor_id, variables_json, created_at) VALUES (7, 'PI', 'agent', '{}', '2026-01-01T00:00:00Z')").run();
  await store.release("o/r#1", "task_completion:7", "agent", "x", "2026-01-01T00:00:00Z");
  assert.deepEqual(await store.releasedPrKeys(), ["o/r#1"]);
  db.prepare("UPDATE task_completions SET reverted = 1 WHERE id = 7").run();
  assert.deepEqual(await store.releasedPrKeys(), []);
  assert.ok(db.prepare("SELECT 1 FROM pr_releases WHERE pr_key = 'o/r#1' AND source = 'task_completion:7'").get());
});

test("#1379 leave -> converge -> first ingestion: the older answer never creates an active release", async () => {
  const { db, q } = releaseDb();
  const store = sqlPrReleaseStore(q);
  for (const id of [1, 2]) db.prepare("INSERT INTO task_completions (id, process_instance_key, actor_id, variables_json, created_at) VALUES (?, 'PI', 'op', '{}', 't')").run(id);
  await clearPrRelease(q, "o/r#1", "2026-01-02T00:00:00Z");
  await store.release("o/r#1", "task_completion:1", "op", "x", "2026-01-01T00:00:00Z");
  assert.deepEqual(await store.releasedPrKeys(), []);
  // A leave answered AFTER the re-entry still releases it.
  await store.release("o/r#1", "task_completion:2", "op", "x", "2026-01-03T00:00:00Z");
  assert.deepEqual(await store.releasedPrKeys(), ["o/r#1"]);
});

test("#1379 shouldClearReleaseOnSubmit: internal no-op handoffs preserve releases", () => {
  assert.equal(shouldClearReleaseOnSubmit("PI-1", { prKey: "o/r#1", alreadyRunning: true }), false);
  assert.equal(shouldClearReleaseOnSubmit("PI-1", { prKey: "o/r#1", processInstanceKey: "PI-2" }), true);
  assert.equal(shouldClearReleaseOnSubmit(null, { prKey: "o/r#1", alreadyRunning: true }), true);
});

test("#1379 parseLeaveAnswer normalises through the canonical PR grammar", () => {
  assert.deepEqual(parseLeaveAnswer("leave: https://www.github.com/o/r/pull/42/files, o/r#042"), ["o/r#42"]);
  assert.deepEqual(parseLeaveAnswer("leave: https://notgithub.com/o/r/pull/1 a/b/c#9"), []);
});

test("#1379 a release whose source completion was rolled back (deleted) stops releasing the PR", async () => {
  const { db, q } = releaseDb();
  const store = sqlPrReleaseStore(q);
  db.prepare("INSERT INTO task_completions (id, process_instance_key, actor_id, variables_json, created_at) VALUES (8, 'PI', 'op', '{}', '2026-01-01T00:00:00Z')").run();
  await store.release("o/r#1", "task_completion:8", "op", "x", "2026-01-01T00:00:00Z");
  assert.deepEqual(await store.releasedPrKeys(), ["o/r#1"]);
  db.prepare("DELETE FROM task_completions WHERE id = 8").run();
  assert.deepEqual(await store.releasedPrKeys(), []);
});

test("#1379 converge: a release ingested racing the clear is cleared (older) or kept (newer)", async () => {
  const { db, q } = releaseDb();
  const store = sqlPrReleaseStore(q);
  // Seed the matching non-reverted completions: without them releasedPrKeys() ignores the raced
  // release whether or not it was cleared, so the assertion could not catch a broken clear order.
  for (const id of [1, 2]) db.prepare("INSERT INTO task_completions (id, process_instance_key, actor_id, variables_json, created_at) VALUES (?, 'PI', 'op', '{}', 't')").run(id);
  const realExec = q.exec.bind(q);
  let raced = false;
  const racing: ReleaseQuerier = {
    query: q.query.bind(q),
    exec: async (sql, params) => {
      const r = await realExec(sql, params);
      if (!raced) {
        raced = true; // ingestion lands between the two clear statements
        await store.release("o/r#1", "task_completion:1", "op", "x", "2026-01-01T00:00:00Z");
      }
      return r;
    },
  };
  await clearPrRelease(racing, "o/r#1", "2026-01-02T00:00:00Z");
  assert.deepEqual(await store.releasedPrKeys(), []);
  // A leave answered after the converge still releases it.
  await store.release("o/r#1", "task_completion:2", "op", "x", "2026-01-03T00:00:00Z");
  assert.deepEqual(await store.releasedPrKeys(), ["o/r#1"]);
});

test("#1379 PR identity is case-insensitive across release storage, matching, and clearing", async () => {
  const { q } = releaseDb();
  const store = sqlPrReleaseStore(q);
  await store.release("Acme/App#42", "manual", "op", "x", "2026-01-01T00:00:00Z");
  const released = new Set(await store.releasedPrKeys());
  assert.deepEqual(classifyOrphans("acme/app", [pr(42)], [{ pr_key: "acme/app#42", derived_status: "abandoned" }], new Set(), released), []);
  // Cancel matching is case-insensitive too.
  assert.deepEqual(classifyOrphans("acme/app", [pr(42)], [{ pr_key: "Acme/App#42", derived_status: "abandoned", operator_cancelled: true }]), []);
  await clearPrRelease(q, "acme/app#42", "2026-01-02T00:00:00Z");
  assert.deepEqual(await store.releasedPrKeys(), []);
});


test("#1667 classifyOrphans skips a PR assigned only to other logins; ours or unassigned stay orphans", () => {
  const open = [pr(1, { assignees: ["Someone"] }), pr(2, { assignees: ["NWF-Bot", "someone"] }), pr(3)];
  assert.deepEqual(
    classifyOrphans("o/r", open, [], new Set(), new Set(), "nwf-bot").map((o) => o.prKey),
    ["o/r#2", "o/r#3"],
  );
  // An unresolved viewer applies no assignee filter.
  assert.equal(classifyOrphans("o/r", open, [], new Set(), new Set(), null).length, 3);
  assert.equal(heldByOthers(["a"], "b"), true);
  assert.equal(heldByOthers([], "b"), false);
});

test("#1667 pollOrphanPrSweep resolves the viewer only when an open PR is assigned", async () => {
  resetOrphanSweepState();
  let viewerCalls = 0;
  const store = featureEscalationsOrphanStore(memTable());
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine double
  const engine: any = { createInstance: async () => ({ processInstanceKey: "1" }) };
  const rows = [{ pr_key: "o/r#9", derived_status: "merged", repo: "o/r" }];
  const found = await pollOrphanPrSweep(async () => rows, engine, store, "", "PT24H", {
    listOpen: async () => [pr(9, { assignees: ["other"] })],
    viewerLogin: async () => {
      viewerCalls += 1;
      return "nwf-bot";
    },
  });
  assert.deepEqual(found, []);
  assert.equal(viewerCalls, 1);
});

test("#1667 an unresolved viewer with an assigned open PR fails closed: no escalation, retried next pass", async () => {
  resetOrphanSweepState();
  let created = 0;
  const store = featureEscalationsOrphanStore(memTable());
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine double
  const engine: any = {
    createInstance: async () => {
      created += 1;
      return { processInstanceKey: "1" };
    },
  };
  const rows = [{ pr_key: "o/r#9", derived_status: "merged", repo: "o/r" }];
  const found = await pollOrphanPrSweep(async () => rows, engine, store, "", "PT24H", {
    listOpen: async () => [pr(9, { assignees: ["other"] })],
    viewerLogin: async () => null,
  });
  assert.equal(found, null);
  assert.equal(created, 0);
});
