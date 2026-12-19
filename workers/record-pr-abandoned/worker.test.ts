// Unit coverage for pr.record-pr-abandoned (issue #1318): a PR convergence run abandoned at the
// lock-drain escalation must persist `abandoned` on its own incarnation (plus its linked plan tasks and
// an intentional release), never on a reopened run or any terminal row. Exercises the real SQL guards.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { serialTx } from "../../app/serialTx.ts";
import { PR_TERMINAL_STATUSES } from "../../app/pullRequestReadModel.ts";
import { noopLog } from "../../test/log.ts";
import handler, { PR_LOCK_ABANDONED_OUTCOME } from "./worker.ts";

function db(prStatus: string, processKey = "pi-1"): DatabaseSync {
  const d = new DatabaseSync(":memory:");
  d.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, process_key TEXT, status TEXT, outcome TEXT, updated_at TEXT);
    CREATE TABLE plan_tasks (id TEXT PRIMARY KEY, pr_key TEXT, status TEXT, updated_at TEXT);
    CREATE TABLE pr_releases (id INTEGER PRIMARY KEY AUTOINCREMENT, pr_key TEXT NOT NULL, source TEXT NOT NULL,
      released_by TEXT NOT NULL, reason TEXT, released_at TEXT NOT NULL, cleared_at TEXT, UNIQUE (pr_key, source));`);
  d.prepare("INSERT INTO pull_requests VALUES (?, ?, ?, NULL, NULL)").run("o/r#1", processKey, prStatus);
  d.prepare("INSERT INTO plan_tasks VALUES ('t1', 'o/r#1', 'opened', NULL)").run();
  return d;
}

// biome-ignore lint/suspicious/noExplicitAny: thin DataLayer double over a real SQLite db
function app(d: DatabaseSync): any {
  const q = {
    query: (sql: string, p: unknown[] = []) => Promise.resolve(d.prepare(sql).all(...(p as never[]))),
    exec: (sql: string, p: unknown[] = []) => Promise.resolve({ changed: Number(d.prepare(sql).run(...(p as never[])).changes) }),
  };
  const src = {
    ...q,
    tx: async <T>(fn: (h: typeof q) => Promise<T>): Promise<T> => {
      d.exec("BEGIN");
      try {
        const r = await fn(q);
        d.exec("COMMIT");
        return r;
      } catch (e) {
        d.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return { data: { open: () => src }, log: noopLog() };
}

// biome-ignore lint/suspicious/noExplicitAny: job double
const job = (vars: Record<string, unknown>, pik: unknown = "pi-1"): any => ({ variables: vars, processInstanceKey: pik });

const row = (d: DatabaseSync) => d.prepare("SELECT status, outcome FROM pull_requests").get();
const task = (d: DatabaseSync) => d.prepare("SELECT status FROM plan_tasks").get()?.status;
const releases = (d: DatabaseSync) => d.prepare("SELECT COUNT(*) AS n FROM pr_releases WHERE cleared_at IS NULL").get()?.n;

test("record-pr-abandoned: abandons the live run, its linked plan tasks, and records an intentional release", async () => {
  const d = db("converging");
  await handler(job({ prKey: "o/r#1" }), app(d));
  assertEquals(row(d)?.status, "abandoned");
  assertEquals(row(d)?.outcome, PR_LOCK_ABANDONED_OUTCOME);
  assertEquals(task(d), "abandoned");
  assertEquals(releases(d), 1);
  await handler(job({ prKey: "o/r#1" }), app(d)); // idempotent retry
  assertEquals(releases(d), 1);
});

test("record-pr-abandoned: never touches a reopened incarnation", async () => {
  const d = db("converging", "pi-2");
  await handler(job({ prKey: "o/r#1" }), app(d));
  assertEquals(row(d)?.status, "converging");
  assertEquals(task(d), "opened");
  assertEquals(releases(d), 0);
});

for (const status of PR_TERMINAL_STATUSES) {
  test(`record-pr-abandoned: never overwrites a terminal '${status}' row`, async () => {
    const d = db(status);
    await handler(job({ prKey: "o/r#1" }), app(d));
    assertEquals(row(d)?.status, status);
    assertEquals(row(d)?.outcome, null);
    assertEquals(task(d), "opened");
    assertEquals(releases(d), 0);
  });
}

test("record-pr-abandoned: fails fast without prKey or processInstanceKey", async () => {
  await assertRejects(() => Promise.resolve(handler(job({}), app(db("converging")))));
  await assertRejects(() => Promise.resolve(handler(job({ prKey: "o/r#1" }, null), app(db("converging")))));
});

test("record-pr-abandoned: an overlapping failing transaction cannot roll back the abandonment", async () => {
  const d = db("converging");
  const a = app(d);
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const failing = serialTx(a.data.open(), async () => {
    await gate;
    throw new Error("boom");
  });
  const done = handler(job({ prKey: "o/r#1" }), a);
  release();
  await assertRejects(() => failing);
  await done;
  assertEquals(row(d)?.status, "abandoned");
  assertEquals(task(d), "abandoned");
  assertEquals(releases(d), 1);
});
