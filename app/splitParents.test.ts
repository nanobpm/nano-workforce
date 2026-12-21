// Issue #1765: settle split parents — close when all follow-ups complete, escalate partial merges with
// no follow-ups, surface a remainder lost to a not-planned follow-up.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { decideSplitParent, type IssueClosure, isSplitRunCurrent, listMergedSplitRuns, pollSplitParents, SPLIT_PARENT_MAX_PER_PASS, SPLIT_PARENT_LINK_KEY, SPLIT_PARENT_RECHECK_MS, type SplitParentRun, splitParentStore } from "./splitParents.ts";
import { defaultPrMergedAt } from "./followUpGithub.ts";

const run = (followUps: string[]): SplitParentRun => ({ feature_key: "o/r#969", repo: "o/r", issue_number: 969, pr_key: "o/r#1442", followUps });
const open: IssueClosure = { state: "open" };
const done: IssueClosure = { state: "closed", reason: "completed" };
const notPlanned: IssueClosure = { state: "closed", reason: "not_planned" };

test("merged partial PR with no follow-ups escalates (#1688 shape)", () => {
  const d = decideSplitParent(run([]), open, new Map());
  assertEquals(d.kind, "escalate");
  assert(d.kind === "escalate" && d.reason === "no-followups" && d.question.includes("o/r#1442"));
});

test("all follow-ups completed closes the parent with a comment linking PR and follow-ups (#969 shape)", () => {
  const d = decideSplitParent(run(["o/r#1441"]), open, new Map([["o/r#1441", done]]));
  assertEquals(d.kind, "close");
  assert(d.kind === "close" && d.comment.includes("o/r#1442") && d.comment.includes("o/r#1441") && d.comment.includes("<!-- nano-agent -->"));
});

test("a follow-up closed as not planned escalates instead of closing (remainder lost)", () => {
  const d = decideSplitParent(run(["o/r#1441", "o/r#1444"]), open, new Map([["o/r#1441", done], ["o/r#1444", notPlanned]]));
  assert(d.kind === "escalate" && d.reason === "remainder-lost" && d.question.includes("o/r#1444"));
  // Surfaced even while a sibling follow-up is still open.
  const d2 = decideSplitParent(run(["o/r#1441", "o/r#1444"]), open, new Map([["o/r#1441", open], ["o/r#1444", { state: "closed", reason: "duplicate" }]]));
  assert(d2.kind === "escalate" && d2.reason === "remainder-lost");
});

test("open follow-up owns the parent; closed or unreadable parent and unreadable follow-up decide nothing", () => {
  assertEquals(decideSplitParent(run(["o/r#1"]), open, new Map([["o/r#1", open]])).kind, "none");
  assertEquals(decideSplitParent(run([]), done, new Map()).kind, "none");
  assertEquals(decideSplitParent(run([]), null, new Map()).kind, "none");
  assertEquals(decideSplitParent(run(["o/r#1"]), open, new Map([["o/r#1", null]])).kind, "none");
});

test("pollSplitParents closes, raises once (durable dedupe), and throttles", async () => {
  const runs: SplitParentRun[] = [
    { feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#10", followUps: ["o/r#11"] },
    { feature_key: "o/r#2", repo: "o/r", issue_number: 2, pr_key: "o/r#20", followUps: [] },
  ];
  const states: Record<number, IssueClosure> = { 1: open, 2: open, 11: done };
  const closed: number[] = [];
  const comments: number[] = [];
  const ledger = new Set<string>();
  let created = 0;
  let t = 1_000;
  const checked = new Map<string, number>();
  // biome-ignore lint/suspicious/noExplicitAny: test double for the engine seam
  const engine: any = { createInstance: async () => ({ processInstanceKey: String(++created) }) };
  const deps = {
    listRuns: async () => runs,
    issueClosure: async (_r: string, n: number) => states[n] ?? null,
    reopenedAt: async () => 0,
    liveOwner: async () => false,
    openSubIssues: async (): Promise<readonly string[] | null> => [],
    prMergedAt: async () => 1,
    stillCurrent: () => true,
    closeIssue: async (_r: string, n: number) => {
      closed.push(n);
      states[n] = done;
    },
    commentIssue: async (_r: string, n: number) => void comments.push(n),
    hasComment: async () => false,
    engine,
    store: { has: async (fp: string) => ledger.has(fp), reserve: async (fp: string) => void ledger.add(fp), record: async () => {} },
    slaTimeout: "PT24H",
    now: () => t,
    checked,
    log: () => {},
  };
  const r1 = await pollSplitParents(deps);
  assertEquals(r1, { closed: ["o/r#1"], raised: ["o/r#2"] });
  assertEquals(closed, [1]);
  assertEquals(comments, [1]);
  t += SPLIT_PARENT_RECHECK_MS;
  const r2 = await pollSplitParents(deps);
  assertEquals(r2, { closed: [], raised: [] });
  assertEquals(created, 1);
});

test("listMergedSplitRuns reads harvested merged runs and their follow-ups (PR refs and the parent excluded)", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(":memory:");
  raw.exec(
    "CREATE TABLE feature_runs (feature_key TEXT, repo TEXT, issue_number INTEGER, pr_key TEXT, status TEXT, base_branch TEXT DEFAULT NULL);" +
      "CREATE TABLE followup_harvests (pr_key TEXT, skipped INTEGER);" +
      "CREATE TABLE followups (pr_key TEXT, issue_ref TEXT, reason TEXT, parent_ref TEXT);" +
      "CREATE TABLE followup_prior_runs (pr_key TEXT, feature_key TEXT);" +
      "CREATE TABLE split_parent_unverified (feature_key TEXT);" +
      "INSERT INTO feature_runs (feature_key, repo, issue_number, pr_key, status) VALUES ('o/r#1','o/r',1,'o/r#10','merged'),('o/r#2','o/r',2,'o/r#20','merged'),('o/r#3','o/r',3,'o/r#30','converging'),('o/r#4','o/r',4,'o/r#40','merged');" +
      // o/r#40's harvest was SKIPPED (out of the no-backfill window): never read as "zero follow-ups".
      "INSERT INTO followup_harvests VALUES ('o/r#10',NULL),('o/r#30',NULL),('o/r#40',1);" +
      "INSERT INTO followups VALUES ('o/r#10','o/r#11',NULL,NULL),('o/r#10','o/r#12','reference is a pull request, not an issue',NULL),('o/r#10','o/r#1',NULL,NULL);",
  );
  const db = { all: <T>(sql: string, params: unknown[] = []): T[] => raw.prepare(sql).all(...params.map(String)) as T[] };
  assertEquals(listMergedSplitRuns(db), [{ feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#10", followUps: ["o/r#11"], pendingPriorPrs: [] }]);
});

test("a follow-up closed with an unknown reason never closes the parent (fails closed)", () => {
  const unknown: IssueClosure = { state: "closed", reason: null };
  assertEquals(decideSplitParent(run(["o/r#1441"]), open, new Map([["o/r#1441", unknown]])).kind, "none");
  assertEquals(decideSplitParent(run(["o/r#1441", "o/r#2"]), open, new Map([["o/r#1441", done], ["o/r#2", unknown]])).kind, "none");
});

test("pollSplitParents re-arms an escalation whose SLA expired unanswered, but not a live one", async () => {
  const runs: SplitParentRun[] = [{ feature_key: "o/r#2", repo: "o/r", issue_number: 2, pr_key: "o/r#20", followUps: [] }];
  const ledger = new Set<string>();
  let created = 0;
  let t = 0;
  const checked = new Map<string, number>();
  // biome-ignore lint/suspicious/noExplicitAny: test double for the engine seam
  const engine: any = { createInstance: async () => ({ processInstanceKey: String(++created) }) };
  const deps = {
    listRuns: async () => runs,
    issueClosure: async () => open,
    reopenedAt: async () => 0,
    liveOwner: async () => false,
    openSubIssues: async (): Promise<readonly string[] | null> => [],
    prMergedAt: async () => 1,
    stillCurrent: () => true,
    closeIssue: async () => {},
    commentIssue: async () => {},
    hasComment: async () => false,
    engine,
    store: { has: async (fp: string) => ledger.has(fp), reserve: async (fp: string) => void ledger.add(fp), record: async () => {} },
    slaTimeout: "PT2H",
    now: () => t,
    checked,
    log: () => {},
  };
  await pollSplitParents(deps);
  assertEquals(created, 1);
  t += 2 * 60 * 60 * 1000; // next SLA window: the task may still be live → no duplicate
  await pollSplitParents(deps);
  assertEquals(created, 1);
  t += 2 * 60 * 60 * 1000; // two windows on: the SLA expired unanswered → re-armed
  await pollSplitParents(deps);
  assertEquals(created, 2);
});

// Review round 3 (#1765): settlement-evidence classes.
const settleDeps = (over: Record<string, unknown>) => {
  const raised: string[] = [];
  const closed: number[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: test double for the engine seam
  const engine: any = { createInstance: async () => ({ processInstanceKey: String(raised.push("x")) }) };
  return {
    raised,
    closed,
    deps: {
      listRuns: async () => [run(["o/r#1441"])],
      issueClosure: async (_r: string, n: number): Promise<IssueClosure> => (n === 969 ? open : done),
      reopenedAt: async (): Promise<number | null> => 0,
      liveOwner: async (): Promise<boolean | null> => false,
      openSubIssues: async (): Promise<readonly string[] | null> => [],
      prMergedAt: async (): Promise<number | null> => 1_000,
      stillCurrent: () => true,
      closeIssue: async (_r: string, n: number) => void closed.push(n),
      commentIssue: async () => {},
      hasComment: async () => false,
      engine,
      store: { has: async () => false, reserve: async () => {}, record: async () => {} },
      slaTimeout: "PT24H",
      checked: new Map<string, number>(),
      log: () => {},
      ...over,
    },
  };
};

test("a parent reopened after the merge is never re-settled with the old evidence (close → reopen)", async () => {
  const a = settleDeps({ reopenedAt: async () => 2_000 });
  assertEquals(await pollSplitParents(a.deps), { closed: [], raised: [] });
  const b = settleDeps({ reopenedAt: async () => 2_000, listRuns: async () => [run([])] });
  assertEquals(await pollSplitParents(b.deps), { closed: [], raised: [] });
  // Unreadable reopen history or merge time fails closed.
  assertEquals((await pollSplitParents(settleDeps({ reopenedAt: async () => null }).deps)).closed, []);
  assertEquals((await pollSplitParents(settleDeps({ prMergedAt: async () => null }).deps)).closed, []);
  // A reopen BEFORE the merge does not block.
  assertEquals((await pollSplitParents(settleDeps({ reopenedAt: async () => 500, issueClosure: async (_r: string, n: number): Promise<IssueClosure> => (n === 969 ? open : { ...done, closedAt: 800 }) }).deps)).closed, ["o/r#969"]);
});

test("reopen epoch: pre-reopen completed follow-ups never settle the parent; unfinished prior work is kept", async () => {
  // Reopen at 2_000, a new partial PR merged at 3_000 with an empty harvest; the old follow-up closed at 1_500.
  const old: IssueClosure = { state: "closed", reason: "completed", closedAt: 1_500 };
  const fresh: IssueClosure = { state: "closed", reason: "completed", closedAt: 2_500 };
  const at = (fu: IssueClosure) => async (_r: string, n: number): Promise<IssueClosure> => (n === 969 ? open : fu);
  const base = { reopenedAt: async () => 2_000, prMergedAt: async () => 3_000 };
  const stale = settleDeps({ ...base, issueClosure: at(old) });
  assertEquals(await pollSplitParents(stale.deps), { closed: [], raised: ["o/r#969"] });
  // Unknown close time is undecided evidence: neither close nor escalate on it (fail closed, retry).
  const unknown = settleDeps({ ...base, issueClosure: at(done) });
  assertEquals(await pollSplitParents(unknown.deps), { closed: [], raised: [] });
  // Not-planned before the reopen is stale too: no remainder-lost task from the previous epoch.
  const np = settleDeps({ ...base, issueClosure: at({ state: "closed", reason: "not_planned", closedAt: 1_500 }) });
  assertEquals(await pollSplitParents(np.deps), { closed: [], raised: ["o/r#969"] });
  // Completed after the reopen counts.
  assertEquals((await pollSplitParents(settleDeps({ ...base, issueClosure: at(fresh) }).deps)).closed, ["o/r#969"]);
  // Mixed: a fresh completed sibling must not settle the parent while another sibling's close time is
  // unknown — the unknown closure is retained as undecided evidence (#1768 review).
  const mixed = settleDeps({
    ...base,
    listRuns: async () => [run(["o/r#1441", "o/r#1442"])],
    issueClosure: async (_r: string, n: number): Promise<IssueClosure> => (n === 969 ? open : n === 1441 ? fresh : done),
  });
  assertEquals(await pollSplitParents(mixed.deps), { closed: [], raised: [] });
  assertEquals(mixed.closed, []);
  // Mixed with a confirmed pre-reopen sibling: that one is dropped, the fresh one settles.
  const dropped = settleDeps({
    ...base,
    listRuns: async () => [run(["o/r#1441", "o/r#1442"])],
    issueClosure: async (_r: string, n: number): Promise<IssueClosure> => (n === 969 ? open : n === 1441 ? fresh : old),
  });
  assertEquals((await pollSplitParents(dropped.deps)).closed, ["o/r#969"]);
  // An unfinished prior follow-up still owns the parent.
  assertEquals(await pollSplitParents(settleDeps({ ...base, issueClosure: at(open) }).deps), { closed: [], raised: [] });
});

test("a redispatched run (no longer the same merged incarnation) is neither closed nor escalated", async () => {
  const a = settleDeps({ stillCurrent: () => false });
  assertEquals(await pollSplitParents(a.deps), { closed: [], raised: [] });
  assertEquals(a.closed, []);
  const b = settleDeps({ stillCurrent: () => false, listRuns: async () => [run([])] });
  assertEquals(await pollSplitParents(b.deps), { closed: [], raised: [] });
  assertEquals(b.raised, []);
});

test("a ref confirmed as a PR at settlement is excluded; the remaining issues decide", () => {
  const pr: IssueClosure = { state: "pull_request" };
  assertEquals(decideSplitParent(run(["o/r#5", "o/r#1441"]), open, new Map([["o/r#5", pr], ["o/r#1441", done]])).kind, "close");
  const d = decideSplitParent(run(["o/r#5"]), open, new Map([["o/r#5", pr]]));
  assert(d.kind === "escalate" && d.reason === "no-followups");
});

test("listMergedSplitRuns unions follow-ups across prior PR incarnations; isSplitRunCurrent pins the incarnation", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(":memory:");
  raw.exec(
    "CREATE TABLE feature_runs (feature_key TEXT, repo TEXT, issue_number INTEGER, pr_key TEXT, status TEXT, base_branch TEXT DEFAULT NULL);" +
      "CREATE TABLE followup_harvests (pr_key TEXT, skipped INTEGER);" +
      "CREATE TABLE followups (pr_key TEXT, issue_ref TEXT, reason TEXT, parent_ref TEXT);" +
      "CREATE TABLE followup_prior_runs (pr_key TEXT, feature_key TEXT);" +
      "CREATE TABLE split_parent_unverified (feature_key TEXT);" +
      "INSERT INTO feature_runs (feature_key, repo, issue_number, pr_key, status) VALUES ('o/r#1','o/r',1,'o/r#20','merged');" +
      "INSERT INTO followup_harvests VALUES ('o/r#20',NULL);" +
      "INSERT INTO followup_prior_runs VALUES ('o/r#10','o/r#1');" +
      "INSERT INTO followups VALUES ('o/r#10','o/r#11',NULL,NULL),('o/r#20','o/r#12',NULL,NULL),('o/r#20','O/R#11',NULL,NULL);",
  );
  const db = { all: <T>(sql: string, params: unknown[] = []): T[] => raw.prepare(sql).all(...params.map(String)) as T[] };
  const [r] = listMergedSplitRuns(db);
  assertEquals(r?.followUps.map((x) => x.toLowerCase()), ["o/r#11", "o/r#12"]);
  assert(r !== undefined && isSplitRunCurrent(db, r));
  raw.exec("UPDATE feature_runs SET status = 'converging', pr_key = NULL");
  assert(r !== undefined && !isSplitRunCurrent(db, r));
});

test("listMergedSplitRuns: case-insensitive keys, parent_ref history, skipped/unharvested prior PRs", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(":memory:");
  raw.exec(
    "CREATE TABLE feature_runs (feature_key TEXT, repo TEXT, issue_number INTEGER, pr_key TEXT, status TEXT, base_branch TEXT DEFAULT NULL);" +
      "CREATE TABLE followup_harvests (pr_key TEXT, skipped INTEGER);" +
      "CREATE TABLE followups (pr_key TEXT, issue_ref TEXT, reason TEXT, parent_ref TEXT);" +
      "CREATE TABLE followup_prior_runs (pr_key TEXT, feature_key TEXT);" +
      "CREATE TABLE split_parent_unverified (feature_key TEXT);" +
      "INSERT INTO feature_runs (feature_key, repo, issue_number, pr_key, status) VALUES ('o/r#1','o/r',1,'O/R#20','merged'),('o/r#2','o/r',2,'o/r#40','merged');" +
      // Mixed-case harvest key still joins; a prior PR stored as O/R#10 still contributes; an
      // already-harvested prior PR (o/r#5, never in followup_prior_runs) contributes via parent_ref.
      "INSERT INTO followup_harvests VALUES ('o/r#20',NULL),('o/r#40',NULL),('o/r#30',1);" +
      "INSERT INTO followup_prior_runs VALUES ('O/R#10','o/r#1'),('o/r#15','O/R#1'),('o/r#30','o/r#2');" +
      "INSERT INTO followups VALUES ('o/r#10','o/r#11',NULL,NULL),('o/r#5','o/r#13',NULL,'O/R#1'),('o/r#20','o/r#12',NULL,NULL);",
  );
  const db = { all: <T>(sql: string, params: unknown[] = []): T[] => raw.prepare(sql).all(...params.map(String)) as T[] };
  const runs = listMergedSplitRuns(db);
  // o/r#2 is excluded: its prior PR o/r#30 merged but its harvest was skipped (follow-ups unknowable).
  assertEquals(runs.map((r) => r.feature_key), ["o/r#1"]);
  assertEquals(runs[0]?.followUps, ["o/r#11", "o/r#12", "o/r#13"]);
  // Prior PRs without any harvest are surfaced so the pass can check whether they merged.
  assertEquals(runs[0]?.pendingPriorPrs?.map((k) => k.toLowerCase()).sort(), ["o/r#10", "o/r#15"]);
});

test("pollSplitParents waits while an unharvested prior PR is merged, proceeds when it never merged", async () => {
  for (const [priorMerged, expectClosed] of [[1, false], [null, true]] as const) {
    let closed = 0;
    const r = await pollSplitParents({
      listRuns: async () => [{ feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#20", followUps: ["o/r#11"], pendingPriorPrs: ["o/r#10"] }],
      issueClosure: async (_repo, n) => (n === 1 ? { state: "open" } : { state: "closed", reason: "completed" }),
      reopenedAt: async () => 0,
      liveOwner: async () => false,
      openSubIssues: async (): Promise<readonly string[] | null> => [],
      prMergedAt: async (k) => (k === "o/r#10" ? priorMerged : 5),
      stillCurrent: () => true,
      closeIssue: async () => {
        closed++;
      },
      commentIssue: async () => {},
      hasComment: async () => false,
      engine: { createInstance: async () => ({ processInstanceKey: "1" }) } as never,
      store: { has: async () => false, reserve: async () => {}, record: async () => {} },
      slaTimeout: "PT24H",
      checked: new Map(),
    });
    assertEquals(r.closed.length > 0, expectClosed);
    assertEquals(closed > 0, expectClosed);
  }
});

test("#1765 review: defaultPrMergedAt returns null only for a confirmed unmerged PR, throws when unreadable", async () => {
  const at = (res: unknown, fail = false) =>
    defaultPrMergedAt("t", async () => {
      if (fail) throw new Error("boom");
      return res;
    });
  assertEquals(await at({ merged: false })("o/r#1"), null);
  assertEquals(await at({ merged: true, merged_at: "2026-01-01T00:00:00Z" })("o/r#1"), Date.parse("2026-01-01T00:00:00Z"));
  for (const [fn, key] of [
    [at(null, true), "o/r#1"],
    [at({}), "o/r#1"],
    [at({ merged: true, merged_at: "nope" }), "o/r#1"],
    [at({ merged: false }), "not-a-key"],
  ] as const) {
    let threw = false;
    await fn(key).catch(() => {
      threw = true;
    });
    assert(threw, `expected throw for ${key}`);
  }
});

test("#1765 review: an unreadable prior PR blocks settlement (never read as unmerged)", async () => {
  let closed = 0;
  await pollSplitParents({
    listRuns: async () => [{ feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#20", followUps: ["o/r#11"], pendingPriorPrs: ["o/r#10"] }],
    issueClosure: async (_repo, n) => (n === 1 ? { state: "open" } : { state: "closed", reason: "completed" }),
    reopenedAt: async () => 0,
    liveOwner: async () => false,
    openSubIssues: async (): Promise<readonly string[] | null> => [],
    prMergedAt: async (k) => {
      if (k === "o/r#10") throw new Error("unreadable");
      return 5;
    },
    stillCurrent: () => true,
    closeIssue: async () => {
      closed++;
    },
    commentIssue: async () => {},
    hasComment: async () => false,
    engine: { createInstance: async () => ({ processInstanceKey: "1" }) } as never,
    store: { has: async () => false, reserve: async () => {}, record: async () => {} },
    slaTimeout: "PT24H",
    checked: new Map(),
  });
  assertEquals(closed, 0);
});

test("#1765 review: case-variant incarnations of one issue never settle (list + stillCurrent)", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(":memory:");
  raw.exec(
    "CREATE TABLE feature_runs (feature_key TEXT, repo TEXT, issue_number INTEGER, pr_key TEXT, status TEXT, base_branch TEXT DEFAULT NULL);" +
      "CREATE TABLE followup_harvests (pr_key TEXT, skipped INTEGER);" +
      "CREATE TABLE followups (pr_key TEXT, issue_ref TEXT, reason TEXT, parent_ref TEXT);" +
      "CREATE TABLE followup_prior_runs (pr_key TEXT, feature_key TEXT);" +
      "CREATE TABLE split_parent_unverified (feature_key TEXT);" +
      "INSERT INTO feature_runs (feature_key, repo, issue_number, pr_key, status) VALUES ('o/r#1','o/r',1,'o/r#20','merged');" +
      "INSERT INTO followup_harvests VALUES ('o/r#20',NULL);" +
      "INSERT INTO followups VALUES ('o/r#20','o/r#11',NULL,NULL);",
  );
  const db = { all: <T>(sql: string, params: unknown[] = []): T[] => raw.prepare(sql).all(...params.map(String)) as T[] };
  const [r] = listMergedSplitRuns(db);
  assert(r !== undefined && isSplitRunCurrent(db, r));
  raw.exec("INSERT INTO feature_runs (feature_key, repo, issue_number, pr_key, status) VALUES ('O/R#1','O/R',1,NULL,'running');");
  assertEquals(listMergedSplitRuns(db), []);
  assert(!isSplitRunCurrent(db, r));
});

test("a live or unreadable parent owner blocks settlement — neither close nor escalate (#1765 review)", async () => {
  for (const owner of [true, null]) {
    const a = settleDeps({ liveOwner: async () => owner });
    assertEquals(await pollSplitParents(a.deps), { closed: [], raised: [] });
    const b = settleDeps({ liveOwner: async () => owner, listRuns: async () => [run([])] });
    assertEquals(await pollSplitParents(b.deps), { closed: [], raised: [] });
    assertEquals(b.raised, []);
  }
  assertEquals((await pollSplitParents(settleDeps({}).deps)).closed, ["o/r#969"]);
});

test("pollSplitParents selects due runs and caps them BEFORE histories load; listMergedSplitRuns honours select", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(":memory:");
  raw.exec(
    "CREATE TABLE feature_runs (feature_key TEXT, repo TEXT, issue_number INTEGER, pr_key TEXT, status TEXT, base_branch TEXT DEFAULT NULL);" +
      "CREATE TABLE followup_harvests (pr_key TEXT, followup_count INTEGER, skipped INTEGER);" +
      "CREATE TABLE followups (pr_key TEXT, issue_ref TEXT, reason TEXT, parent_ref TEXT);" +
      "CREATE TABLE followup_prior_runs (feature_key TEXT, pr_key TEXT);" +
      "CREATE TABLE split_parent_unverified (feature_key TEXT);",
  );
  for (let i = 1; i <= 25; i++) {
    raw.prepare("INSERT INTO feature_runs (feature_key, repo, issue_number, pr_key, status) VALUES (?, 'o/r', ?, ?, 'merged')").run(`o/r#${i}`, i, `o/r#${100 + i}`);
    raw.prepare("INSERT INTO followup_harvests VALUES (?, 1, NULL)").run(`o/r#${100 + i}`);
  }
  let historyQueries = 0;
  const db = {
    all<T>(sql: string, params: unknown[] = []): T[] {
      if (!sql.includes("JOIN followup_harvests")) historyQueries++;
      return raw.prepare(sql).all(...(params as never[])) as T[];
    },
  };
  assertEquals(listMergedSplitRuns(db, () => []), []);
  assertEquals(historyQueries, 0);
  const checked = new Map<string, number>([["o/r#1", 0]]);
  let seen = 0;
  await pollSplitParents({
    ...settleDeps({}).deps,
    issueClosure: async () => ({ state: "closed", reason: "completed" }),
    listRuns: async (select) => {
      const rows = listMergedSplitRuns(db, select);
      seen = rows.length;
      return rows;
    },
    checked,
    now: () => 1,
  });
  // o/r#1 is throttled; the other 24 are due but capped to SPLIT_PARENT_MAX_PER_PASS.
  assertEquals(seen, SPLIT_PARENT_MAX_PER_PASS);
  assert(historyQueries <= SPLIT_PARENT_MAX_PER_PASS * 4);
  assertEquals(checked.get("o/r#1"), 0);
});

test("#1765 review: candidates excluded after selection are throttled, so later eligible runs are reached", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(":memory:");
  raw.exec(
    "CREATE TABLE feature_runs (feature_key TEXT, repo TEXT, issue_number INTEGER, pr_key TEXT, status TEXT, base_branch TEXT DEFAULT NULL);" +
      "CREATE TABLE followup_harvests (pr_key TEXT, followup_count INTEGER, skipped INTEGER);" +
      "CREATE TABLE followups (pr_key TEXT, issue_ref TEXT, reason TEXT, parent_ref TEXT);" +
      "CREATE TABLE followup_prior_runs (feature_key TEXT, pr_key TEXT);" +
      "CREATE TABLE split_parent_unverified (feature_key TEXT);",
  );
  const total = SPLIT_PARENT_MAX_PER_PASS + 1;
  for (let i = 1; i <= total; i++) {
    raw.prepare("INSERT INTO feature_runs (feature_key, repo, issue_number, pr_key, status) VALUES (?, 'o/r', ?, ?, 'merged')").run(`o/r#${i}`, i, `o/r#${100 + i}`);
    raw.prepare("INSERT INTO followup_harvests VALUES (?, 1, NULL)").run(`o/r#${100 + i}`);
    if (i < total) {
      // Excluded: a skipped prior harvest (variant 1) or a case-variant duplicate (variant 2).
      if (i % 2) {
        raw.prepare("INSERT INTO followup_prior_runs VALUES (?, ?)").run(`o/r#${i}`, `o/r#${500 + i}`);
        raw.prepare("INSERT INTO followup_harvests VALUES (?, 0, 1)").run(`o/r#${500 + i}`);
      } else raw.prepare("INSERT INTO feature_runs (feature_key, repo, issue_number, pr_key, status) VALUES (?, 'O/R', ?, NULL, 'running')").run(`O/R#${i}`, i);
    }
  }
  const db = { all: <T>(sql: string, params: unknown[] = []): T[] => raw.prepare(sql).all(...(params as never[])) as T[] };
  const checked = new Map<string, number>();
  const processed: string[] = [];
  const pass = (t: number) =>
    pollSplitParents({
      ...settleDeps({}).deps,
      issueClosure: async (_r: string, n: number) => {
        processed.push(`o/r#${n}`);
        return { state: "closed", reason: "completed" };
      },
      listRuns: async (select) => listMergedSplitRuns(db, select),
      checked,
      now: () => t,
    });
  await pass(1);
  for (let i = 1; i < total; i++) assertEquals(checked.get(`o/r#${i}`), 1);
  await pass(2);
  assert(processed.includes(`o/r#${total}`));
});

test("#1768 review: a merge into a fork or another branch is not delivery to the parent", async () => {
  const pr = (repo: string, ref: string) => ({ merged: true, merged_at: "2026-01-01T00:00:00Z", state: "closed", base: { ref, repo: { full_name: repo } } });
  const at = (res: unknown) => defaultPrMergedAt("t", async () => res);
  const t = Date.parse("2026-01-01T00:00:00Z");
  assertEquals(await at(pr("o/r", "main"))("o/r#1", { repo: "o/r", base: "main" }), t);
  assertEquals(await at(pr("fork/r", "main"))("fork/r#1", { repo: "o/r", base: "main" }), null);
  assertEquals(await at(pr("o/r", "other"))("o/r#1", { repo: "o/r", base: "main" }), null);
  assertEquals(await at(pr("o/r", "other"))("o/r#1", { repo: "o/r" }), t);
  // The pass passes the run's repo/base as the destination.
  const seen: unknown[] = [];
  const s = settleDeps({
    listRuns: async () => [{ ...run(["o/r#1441"]), base_branch: "main" }],
    prMergedAt: async (_k: string, dest?: unknown) => (seen.push(dest), null),
  });
  assertEquals(await pollSplitParents(s.deps), { closed: [], raised: [] });
  assertEquals(seen, [{ repo: "o/r", base: "main" }]);
});

test("#1768 review: a live sibling follow-up does not suppress a remainder-lost escalation", async () => {
  const excludes: unknown[] = [];
  const s = settleDeps({
    listRuns: async () => [run(["o/r#1441", "o/r#1442"])],
    issueClosure: async (_r: string, n: number): Promise<IssueClosure> => (n === 969 || n === 1442 ? open : notPlanned),
    // Only the sibling follow-up o/r#1442 is live; excluding it leaves no owner.
    liveOwner: async (_r: string, _n: number, ex?: readonly string[]) => (excludes.push(ex), !(ex ?? []).includes("o/r#1442")),
  });
  assertEquals(await pollSplitParents(s.deps), { closed: [], raised: ["o/r#969"] });
  assertEquals(excludes, [["o/r#1441", "o/r#1442"]]);
  // A NEW live sub-issue (not a known follow-up) still owns the remainder: no task.
  const owned = settleDeps({
    listRuns: async () => [run(["o/r#1441"])],
    issueClosure: async (_r: string, n: number): Promise<IssueClosure> => (n === 969 ? open : notPlanned),
    liveOwner: async () => true,
  });
  assertEquals(await pollSplitParents(owned.deps), { closed: [], raised: [] });
});

test("listMergedSplitRuns never settles a parent restarted before the #1765 upgrade (unverifiable history)", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(":memory:");
  raw.exec(
    "CREATE TABLE feature_runs (feature_key TEXT, repo TEXT, issue_number INTEGER, pr_key TEXT, status TEXT, base_branch TEXT DEFAULT NULL);" +
      "CREATE TABLE followup_harvests (pr_key TEXT, skipped INTEGER);" +
      "CREATE TABLE followups (pr_key TEXT, issue_ref TEXT, reason TEXT, parent_ref TEXT);" +
      "CREATE TABLE followup_prior_runs (pr_key TEXT, feature_key TEXT);" +
      "CREATE TABLE split_parent_unverified (feature_key TEXT);" +
      "INSERT INTO feature_runs (feature_key, repo, issue_number, pr_key, status) VALUES ('o/r#1','o/r',1,'o/r#20','merged'),('o/r#2','o/r',2,'o/r#40','merged');" +
      "INSERT INTO followup_harvests VALUES ('o/r#20',NULL),('o/r#40',NULL);" +
      "INSERT INTO split_parent_unverified VALUES ('O/R#1');" +
      "INSERT INTO followups VALUES ('o/r#20','o/r#11',NULL,NULL),('o/r#40','o/r#41',NULL,NULL);",
  );
  const db = { all: <T>(sql: string, params: unknown[] = []): T[] => raw.prepare(sql).all(...params.map(String)) as T[] };
  assertEquals(listMergedSplitRuns(db).map((r) => r.feature_key), ["o/r#2"]);
});

test("#1768 review: an open sub-issue without a dispatched run blocks automatic closure (and unreadable fails closed)", async () => {
  const a = settleDeps({ openSubIssues: async () => ["o/r#1500"] });
  assertEquals(await pollSplitParents(a.deps), { closed: [], raised: [] });
  const b = settleDeps({ openSubIssues: async () => null });
  assertEquals(await pollSplitParents(b.deps), { closed: [], raised: [] });
  const c = settleDeps({});
  assertEquals((await pollSplitParents(c.deps)).closed, ["o/r#969"]);
});

test("#1768 review: the remainder-lost fingerprint is stable as more follow-ups are lost", () => {
  const r = (fu: string[]): SplitParentRun => ({ feature_key: "o/r#5", repo: "o/r", issue_number: 5, pr_key: "o/r#50", followUps: fu });
  const one = decideSplitParent(r(["o/r#51", "o/r#52"]), open, new Map<string, IssueClosure>([["o/r#51", notPlanned], ["o/r#52", open]]));
  const two = decideSplitParent(r(["o/r#51", "o/r#52"]), open, new Map<string, IssueClosure>([["o/r#51", notPlanned], ["o/r#52", notPlanned]]));
  assert(one.kind === "escalate" && two.kind === "escalate" && one.fingerprint === two.fingerprint);
  assert(two.kind === "escalate" && two.question.includes("o/r#52"));
});

test("pollSplitParents never duplicates a task when the post-creation write fails (write-ahead reservation)", async () => {
  const runs: SplitParentRun[] = [{ feature_key: "o/r#2", repo: "o/r", issue_number: 2, pr_key: "o/r#20", followUps: [] }];
  const ledger = new Set<string>();
  let created = 0;
  let t = 1_000;
  // biome-ignore lint/suspicious/noExplicitAny: test double for the engine seam
  const engine: any = { createInstance: async () => ({ processInstanceKey: String(++created) }) };
  const deps = {
    listRuns: async () => runs,
    issueClosure: async (): Promise<IssueClosure> => open,
    reopenedAt: async () => 0,
    liveOwner: async () => false,
    openSubIssues: async (): Promise<readonly string[] | null> => [],
    prMergedAt: async () => 1,
    stillCurrent: () => true,
    closeIssue: async () => {},
    commentIssue: async () => {},
    hasComment: async () => false,
    engine,
    store: {
      has: async (fp: string) => ledger.has(fp),
      reserve: async (fp: string) => void ledger.add(fp),
      record: async () => {
        throw new Error("db write failed");
      },
    },
    slaTimeout: "PT24H",
    now: () => t,
    checked: new Map<string, number>(),
    log: () => {},
  };
  await pollSplitParents(deps);
  t += SPLIT_PARENT_RECHECK_MS;
  await pollSplitParents(deps);
  assertEquals(created, 1);
});

test("pollSplitParents raises nothing when the write-ahead reservation fails", async () => {
  const runs: SplitParentRun[] = [{ feature_key: "o/r#2", repo: "o/r", issue_number: 2, pr_key: "o/r#20", followUps: [] }];
  let created = 0;
  // biome-ignore lint/suspicious/noExplicitAny: test double for the engine seam
  const engine: any = { createInstance: async () => ({ processInstanceKey: String(++created) }) };
  const r = await pollSplitParents({
    listRuns: async () => runs,
    issueClosure: async (): Promise<IssueClosure> => open,
    reopenedAt: async () => 0,
    liveOwner: async () => false,
    openSubIssues: async (): Promise<readonly string[] | null> => [],
    prMergedAt: async () => 1,
    stillCurrent: () => true,
    closeIssue: async () => {},
    commentIssue: async () => {},
    hasComment: async () => false,
    engine,
    store: {
      has: async () => false,
      reserve: async () => {
        throw new Error("db write failed");
      },
      record: async () => {},
    },
    slaTimeout: "PT24H",
    now: () => 1_000,
    checked: new Map<string, number>(),
    log: () => {},
  });
  assertEquals(created, 0);
  assertEquals(r.raised, []);
});

function closeFixture() {
  const runs: SplitParentRun[] = [{ feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#10", followUps: ["o/r#11"] }];
  const states: Record<number, IssueClosure> = { 1: open, 11: done };
  const posted: string[] = [];
  const closed: number[] = [];
  let t = 1_000;
  const deps = {
    listRuns: async () => runs,
    issueClosure: async (_r: string, n: number) => states[n] ?? null,
    reopenedAt: async () => 0,
    liveOwner: async () => false,
    openSubIssues: async (): Promise<readonly string[] | null> => [],
    prMergedAt: async () => 1,
    stillCurrent: () => true,
    closeIssue: async (_r: string, n: number) => {
      closed.push(n);
      states[n] = done;
    },
    commentIssue: async (_r: string, _n: number, body: string) => void posted.push(body),
    hasComment: async (_r: string, _n: number, marker: string): Promise<boolean | null> => posted.some((b) => b.includes(marker)),
    // biome-ignore lint/suspicious/noExplicitAny: test double for the engine seam
    engine: { createInstance: async () => ({ processInstanceKey: "1" }) } as any,
    store: { has: async () => false, reserve: async () => {}, record: async () => {} },
    slaTimeout: "PT24H",
    now: () => t,
    checked: new Map<string, number>(),
    log: () => {},
  };
  return { deps, posted, closed, advance: () => void (t += SPLIT_PARENT_RECHECK_MS) };
}

test("a failed evidence comment skips the close (the parent stays open for the next pass)", async () => {
  const f = closeFixture();
  f.deps.commentIssue = async () => {
    throw new Error("boom");
  };
  const r = await pollSplitParents(f.deps);
  assertEquals(r.closed, []);
  assertEquals(f.closed, []);
});

test("a failed close after the evidence comment retries the close without a second comment", async () => {
  const f = closeFixture();
  const realClose = f.deps.closeIssue;
  f.deps.closeIssue = async () => {
    throw new Error("boom");
  };
  assertEquals((await pollSplitParents(f.deps)).closed, []);
  assertEquals(f.posted.length, 1);
  assert(f.posted[0].includes("<!-- nwf-split-parent-close:o/r#1@o/r#10 -->"));
  f.deps.closeIssue = realClose;
  f.advance();
  assertEquals((await pollSplitParents(f.deps)).closed, ["o/r#1"]);
  assertEquals(f.closed, [1]);
  assertEquals(f.posted.length, 1);
});

test("#1768 review: a prior closure's evidence comment (older PR) does not dedupe a new closure's evidence", async () => {
  const f = closeFixture();
  f.posted.push("old evidence <!-- nwf-split-parent-close:o/r#1@o/r#5 -->");
  assertEquals((await pollSplitParents(f.deps)).closed, ["o/r#1"]);
  assertEquals(f.posted.length, 2);
  assert(f.posted[1].includes("o/r#10"));
});

test("#1768 review: a redispatch during the evidence post skips the close", async () => {
  const f = closeFixture();
  let current = true;
  f.deps.stillCurrent = () => current;
  const post = f.deps.commentIssue;
  f.deps.commentIssue = async (r: string, n: number, b: string) => {
    await post(r, n, b);
    current = false;
  };
  assertEquals((await pollSplitParents(f.deps)).closed, []);
  assertEquals(f.closed, []);
});

test("#1768 review: a redispatch during the write-ahead reservation raises no task", async () => {
  const f = closeFixture();
  f.deps.issueClosure = async (_r: string, n: number) => (n === 1 ? open : { state: "closed", reason: "not_planned" });
  let current = true;
  let created = 0;
  f.deps.stillCurrent = () => current;
  f.deps.store = { has: async () => false, reserve: async () => void (current = false), record: async () => {} };
  // biome-ignore lint/suspicious/noExplicitAny: test double for the engine seam
  f.deps.engine = { createInstance: async () => (created++, { processInstanceKey: "1" }) } as any;
  assertEquals((await pollSplitParents(f.deps)).raised, []);
  assertEquals(created, 0);
});

test("#1781: a growing lost follow-up set refreshes the live task's question instead of raising a second task", async () => {
  const rows: Record<string, unknown>[] = [];
  const table = {
    findOne: async (w: Record<string, unknown>) => rows.find((r) => Object.entries(w).every(([k, v]) => r[k] === v)) ?? null,
    insert: async (r: Record<string, unknown>) => {
      if (r.job_key !== null && rows.some((x) => x.feature_key === r.feature_key && x.job_key === r.job_key)) throw new Error("UNIQUE");
      rows.push(r);
    },
  };
  const closures = new Map<string, IssueClosure>([["o/r#71", notPlanned], ["o/r#72", open]]);
  let created = 0;
  // biome-ignore lint/suspicious/noExplicitAny: test double for the engine seam
  const engine: any = { createInstance: async () => ({ processInstanceKey: String(++created) }) };
  const t = 1_000;
  let now = t;
  const deps = {
    listRuns: async (): Promise<SplitParentRun[]> => [{ feature_key: "o/r#7", repo: "o/r", issue_number: 7, pr_key: "o/r#70", followUps: ["o/r#71", "o/r#72"] }],
    issueClosure: async (_r: string, n: number): Promise<IssueClosure> => (n === 7 ? open : (closures.get(`o/r#${n}`) ?? null)),
    reopenedAt: async () => 0,
    liveOwner: async () => false,
    openSubIssues: async (): Promise<readonly string[] | null> => [],
    prMergedAt: async () => 1,
    stillCurrent: () => true,
    closeIssue: async () => {},
    commentIssue: async () => {},
    hasComment: async () => false,
    engine,
    store: splitParentStore(table),
    slaTimeout: "PT24H",
    now: () => now,
    checked: new Map<string, number>(),
    log: () => {},
  };
  assertEquals((await pollSplitParents(deps)).raised, ["o/r#7"]);
  const questions = () => rows.filter((r) => r.feature_key === "1").map((r) => String(r.question));
  assertEquals(questions().length, 1);
  closures.set("o/r#72", notPlanned);
  now += SPLIT_PARENT_RECHECK_MS + 1;
  assertEquals((await pollSplitParents(deps)).raised, []);
  assertEquals(created, 1);
  assertEquals(questions().length, 2);
  assert(questions()[1]?.includes("o/r#72"));
  // Unchanged state: no further append.
  now += SPLIT_PARENT_RECHECK_MS + 1;
  await pollSplitParents(deps);
  assertEquals(questions().length, 2);
});

function versionedTable() {
  const rows: Record<string, unknown>[] = [];
  return {
    rows,
    table: {
      findOne: async (w: Record<string, unknown>) => rows.find((r) => Object.entries(w).every(([k, v]) => r[k] === v)) ?? null,
      insert: async (r: Record<string, unknown>) => {
        if (r.job_key !== null && rows.some((x) => x.feature_key === r.feature_key && x.job_key === r.job_key)) throw new Error("UNIQUE");
        rows.push(r);
      },
    },
  };
}

test("#1781 review: a previously shown question becomes current again (A → B → A)", async () => {
  const { rows, table } = versionedTable();
  const store = splitParentStore(table);
  await store.record("9", "A", "fp");
  assert(await store.refresh?.("fp", "B"));
  assert(await store.refresh?.("fp", "A"));
  assertEquals(await store.refresh?.("fp", "A"), false);
  const qs = rows.filter((r) => r.feature_key === "9").map((r) => r.question);
  assertEquals(qs, ["A", "B", "A"]);
});

test("#1781 review: a failed question publication stays retryable", async () => {
  const { rows, table } = versionedTable();
  const store = splitParentStore(table);
  await store.record("9", "A", "fp");
  const insert = table.insert;
  let failNext = true;
  table.insert = async (r: Record<string, unknown>) => {
    if (failNext && r.feature_key === "9") {
      failNext = false;
      throw new Error("insert failed");
    }
    return insert(r);
  };
  let threw = false;
  await store.refresh?.("fp", "B").catch(() => (threw = true));
  assert(threw);
  assert(await store.refresh?.("fp", "B"));
  assertEquals(rows.filter((r) => r.feature_key === "9").map((r) => r.question), ["A", "B"]);
});

test("#1781 review: the version chain can never lag the published question (A → B → A)", async () => {
  // Publishing and versioning are one insert: there is no failure window in which the inbox shows B
  // while the chain still says A (which would suppress a later return to A).
  const { rows, table } = versionedTable();
  const store = splitParentStore(table);
  await store.record("9", "A", "fp");
  const insert = table.insert;
  let failVersion = true;
  table.insert = async (r: Record<string, unknown>) => {
    if (failVersion && r.feature_key === "9" && r.question === "B") {
      failVersion = false;
      throw new Error("insert failed");
    }
    return insert(r);
  };
  await store.refresh?.("fp", "B").catch(() => undefined);
  assertEquals(await store.refresh?.("fp", "A"), false);
  assert(await store.refresh?.("fp", "B"));
  assert(await store.refresh?.("fp", "A"));
  assertEquals(rows.filter((r) => r.feature_key === "9").map((r) => r.question), ["A", "B", "A"]);
});

function coalesceDeps(table: ReturnType<typeof versionedTable>["table"], closures: Map<string, IssueClosure>, logs: string[]) {
  let created = 0;
  let now = 1_000;
  // biome-ignore lint/suspicious/noExplicitAny: test double for the engine seam
  const engine: any = { createInstance: async () => ({ processInstanceKey: String(++created) }) };
  return {
    advance: () => {
      now += SPLIT_PARENT_RECHECK_MS + 1;
    },
    created: () => created,
    deps: {
      listRuns: async (): Promise<SplitParentRun[]> => [{ feature_key: "o/r#7", repo: "o/r", issue_number: 7, pr_key: "o/r#70", followUps: ["o/r#71", "o/r#72"] }],
      issueClosure: async (_r: string, n: number): Promise<IssueClosure> => (n === 7 ? open : (closures.get(`o/r#${n}`) ?? null)),
      reopenedAt: async () => 0,
      liveOwner: async () => false,
      openSubIssues: async (): Promise<readonly string[] | null> => [],
      prMergedAt: async () => 1,
      stillCurrent: () => true,
      closeIssue: async () => {},
      commentIssue: async () => {},
      hasComment: async () => false,
      engine,
      store: splitParentStore(table),
      slaTimeout: "PT24H",
      now: () => now,
      checked: new Map<string, number>(),
      log: (m: string) => logs.push(m),
    },
  };
}

test("#1781 closer look: a failed version-1 insert in record self-heals on the next pass", async () => {
  const { rows, table } = versionedTable();
  const insert = table.insert;
  let failVersion1 = true;
  table.insert = async (r: Record<string, unknown>) => {
    if (failVersion1 && r.job_key === "1#1") {
      failVersion1 = false;
      throw new Error("insert failed");
    }
    return insert(r);
  };
  const closures = new Map<string, IssueClosure>([["o/r#71", notPlanned], ["o/r#72", open]]);
  const logs: string[] = [];
  const h = coalesceDeps(table, closures, logs);
  assertEquals((await pollSplitParents(h.deps)).raised, ["o/r#7"]);
  assertEquals(rows.filter((r) => r.feature_key === "1").length, 0);
  h.advance();
  assertEquals((await pollSplitParents(h.deps)).raised, []);
  assertEquals(h.created(), 1);
  const qs = rows.filter((r) => r.feature_key === "1");
  assertEquals(qs.length, 1);
  assertEquals(qs[0]?.job_key, "1#1");
  assert(String(qs[0]?.question).includes("o/r#71"));
});

test("#1781 closer look: a live window key with no instance link is logged, not silently skipped", async () => {
  const { rows, table } = versionedTable();
  const insert = table.insert;
  table.insert = async (r: Record<string, unknown>) => {
    if (r.feature_key === SPLIT_PARENT_LINK_KEY) throw new Error("link insert failed");
    return insert(r);
  };
  const closures = new Map<string, IssueClosure>([["o/r#71", notPlanned], ["o/r#72", open]]);
  const logs: string[] = [];
  const h = coalesceDeps(table, closures, logs);
  assertEquals((await pollSplitParents(h.deps)).raised, ["o/r#7"]);
  // A failed link insert must not suppress the initial question publication (#1801 review).
  assertEquals(rows.filter((r) => r.feature_key === "1").length, 1);
  assert(logs.some((m) => m.includes("link insert failed")), logs.join("\n"));
  logs.length = 0;
  h.advance();
  assertEquals((await pollSplitParents(h.deps)).raised, []);
  assertEquals(h.created(), 1);
  assert(logs.some((m) => m.includes("o/r#7") && m.includes("no instance link")), logs.join("\n"));
});
