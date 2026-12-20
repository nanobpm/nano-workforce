// Issue #1765: settle split parents — close when all follow-ups complete, escalate partial merges with
// no follow-ups, surface a remainder lost to a not-planned follow-up.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { decideSplitParent, type IssueClosure, listMergedSplitRuns, pollSplitParents, SPLIT_PARENT_RECHECK_MS, type SplitParentRun } from "./splitParents.ts";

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
    closeIssue: async (_r: string, n: number) => {
      closed.push(n);
      states[n] = done;
    },
    commentIssue: async (_r: string, n: number) => void comments.push(n),
    engine,
    store: { has: async (fp: string) => ledger.has(fp), record: async (fp: string) => void ledger.add(fp) },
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
    "CREATE TABLE feature_runs (feature_key TEXT, repo TEXT, issue_number INTEGER, pr_key TEXT, status TEXT);" +
      "CREATE TABLE followup_harvests (pr_key TEXT, skipped INTEGER);" +
      "CREATE TABLE followups (pr_key TEXT, issue_ref TEXT, reason TEXT);" +
      "INSERT INTO feature_runs VALUES ('o/r#1','o/r',1,'o/r#10','merged'),('o/r#2','o/r',2,'o/r#20','merged'),('o/r#3','o/r',3,'o/r#30','converging'),('o/r#4','o/r',4,'o/r#40','merged');" +
      // o/r#40's harvest was SKIPPED (out of the no-backfill window): never read as "zero follow-ups".
      "INSERT INTO followup_harvests VALUES ('o/r#10',NULL),('o/r#30',NULL),('o/r#40',1);" +
      "INSERT INTO followups VALUES ('o/r#10','o/r#11',NULL),('o/r#10','o/r#12','reference is a pull request, not an issue'),('o/r#10','o/r#1',NULL);",
  );
  const db = { all: <T>(sql: string, params: unknown[] = []): T[] => raw.prepare(sql).all(...params.map(String)) as T[] };
  assertEquals(listMergedSplitRuns(db), [{ feature_key: "o/r#1", repo: "o/r", issue_number: 1, pr_key: "o/r#10", followUps: ["o/r#11"] }]);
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
    closeIssue: async () => {},
    commentIssue: async () => {},
    engine,
    store: { has: async (fp: string) => ledger.has(fp), record: async (fp: string) => void ledger.add(fp) },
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
