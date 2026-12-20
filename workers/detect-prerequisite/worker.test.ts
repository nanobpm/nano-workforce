// Review #1392: an epic slice (noPark) never parks, so its escalation must name the parent PR.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { makeHandler } from "./worker.ts";

const log = { info: () => {}, warn: () => {}, error: () => {} };
const app = { log } as never;
const job = (variables: Record<string, unknown>) => ({ jobKey: "J", processInstanceKey: "PI", variables }) as never;
const detect = makeHandler(async () => ({ merged: false, state: "OPEN" }));

test("noPark: a waiting result escalates with a question naming the parent PR", async () => {
  const out = await detect(job({ status: "waiting", blockedOnPr: "o/r#7", summary: "The required parser has not landed yet.", noPark: true }), app);
  assertEquals(out.prerequisitePr, "o/r#7");
  assertEquals(out.status, "escalated");
  assert(typeof out.question === "string" && out.question.includes("o/r#7"), "question names the parent");
  assert(String(out.question).includes("parser has not landed"), "question carries the agent summary");
});

test("parkable cells get no synthesised question", async () => {
  const out = await detect(job({ status: "waiting", blockedOnPr: "o/r#7" }), app);
  assertEquals(out, { prerequisitePr: "o/r#7" });
});

test("noPark keeps the agent's own question", async () => {
  const out = await detect(job({ status: "escalated", blockedOnPr: "o/r#7", question: "Stack on o/r#7?", noPark: true }), app);
  assertEquals(out, { prerequisitePr: "o/r#7" });
});

// Issue #1419: a parent PR owned by a SAME-WAVE sibling slice routes to replanning, not a human.
const rows = [
  { task_id: "a", wave: 0, pr_key: null },
  { task_id: "b", wave: 0, pr_key: null },
  { task_id: "c", wave: 1, pr_key: "o/r#8" },
];
const siblingDetect = makeHandler(
  async () => ({ merged: false, state: "OPEN" }),
  async (_r, n) => ({ headRef: n === 7 || n === 9 ? "feat/a" : n === 8 ? "feat/c" : "x", headRepo: n === 9 ? "fork/r" : "o/r" }),
  async () => rows,
);

test("noPark: a parent PR on a same-wave sibling's slice branch routes to replan", async () => {
  const out = await siblingDetect(job({ status: "waiting", blockedOnPr: "o/r#7", noPark: true, subjectKey: "o/r#1", task: { id: "b" } }), app);
  assertEquals(out.status, "replan");
  assertEquals(out.replanAfterTask, "a");
  assertEquals(out.prerequisitePr, "o/r#7");
  assertEquals(out.question, undefined);
});

test("noPark: a parent PR owned by a task of ANOTHER wave still escalates", async () => {
  const out = await siblingDetect(job({ status: "waiting", blockedOnPr: "o/r#8", noPark: true, subjectKey: "o/r#1", task: { id: "b" } }), app);
  assertEquals(out.status, "escalated");
  assertEquals(out.replanAfterTask, undefined);
});

test("a parkable (non-epic) cell never consults siblings", async () => {
  const out = await siblingDetect(job({ status: "waiting", blockedOnPr: "o/r#7", subjectKey: "o/r#1", task: { id: "b" } }), app);
  assertEquals(out, { prerequisitePr: "o/r#7" });
});

test("noPark: a same-named slice branch in another repository or a fork is NOT a sibling (review #1753)", async () => {
  const otherRepo = await siblingDetect(job({ status: "waiting", blockedOnPr: "x/y#7", noPark: true, subjectKey: "o/r#1", task: { id: "b" } }), app);
  assertEquals(otherRepo.status, "escalated");
  assertEquals(otherRepo.replanAfterTask, undefined);
  const fork = await siblingDetect(job({ status: "waiting", blockedOnPr: "o/r#9", noPark: true, subjectKey: "o/r#1", task: { id: "b" } }), app);
  assertEquals(fork.status, "escalated");
  assertEquals(fork.replanAfterTask, undefined);
});

// Review #1753: a TRANSIENT read failure must be retried (rethrown), never read as "no sibling" /
// "no prerequisite" — that would escalate a replannable slice to a human.
test("a transient head-read failure is rethrown, not treated as no sibling", async () => {
  const flaky = makeHandler(
    async () => ({ merged: false, state: "OPEN" }),
    async () => {
      throw new Error("github 503 Service Unavailable");
    },
    async () => rows,
  );
  let threw = false;
  await flaky(job({ status: "waiting", blockedOnPr: "o/r#7", noPark: true, subjectKey: "o/r#1", task: { id: "b" } }), app).catch(() => {
    threw = true;
  });
  assert(threw, "transient head read rethrows for retry");
});

test("a transient state-read failure on a text-inferred PR is rethrown, not read as no prerequisite", async () => {
  const flaky = makeHandler(async () => {
    throw new Error("API rate limit exceeded");
  });
  let threw = false;
  await flaky(job({ status: "waiting", question: "Blocked: o/r#7 is not yet merged" }), app).catch(() => {
    threw = true;
  });
  assert(threw, "transient state read rethrows for retry");
});

test("a permanent head-read failure still reads as no sibling", async () => {
  const broken = makeHandler(
    async () => ({ merged: false, state: "OPEN" }),
    async () => {
      throw new Error("github 404 Not Found");
    },
    async () => rows,
  );
  const out = await broken(job({ status: "waiting", blockedOnPr: "o/r#7", noPark: true, subjectKey: "o/r#1", task: { id: "b" } }), app);
  assertEquals(out.status, "escalated");
});
