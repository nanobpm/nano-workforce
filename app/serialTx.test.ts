// Red/green for issue #1210: two concurrent transactions on the shared SQLite connection must not
// nest (`cannot start a transaction within a transaction`).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { serialSync, serialTx } from "./serialTx.ts";

// Mirrors @nanobpm/urban's SqliteGateway.tx: BEGIN, await fn, COMMIT/ROLLBACK on one connection.
function gateway(db: DatabaseSync) {
  const g = {
    exec: async (sql: string, params: (string | number)[] = []) => {
      db.prepare(sql).run(...params);
    },
    async tx<T>(fn: (t: typeof g) => Promise<T>): Promise<T> {
      db.exec("BEGIN");
      try {
        const out = await fn(g);
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return g;
}

test("concurrent serialTx calls on one connection never nest BEGIN (#1210)", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE t (v INTEGER)`);
  const body = async (t: ReturnType<typeof gateway>, v: number) => {
    await t.exec(`INSERT INTO t (v) VALUES (?)`, [v]);
    await new Promise((r) => setTimeout(r, 5));
    return v;
  };
  const res = await Promise.all([serialTx(gateway(db), (t) => body(t, 1)), serialTx(gateway(db), (t) => body(t, 2))]);
  assertEquals(res, [1, 2]);
  assertEquals(db.prepare(`SELECT COUNT(*) AS n FROM t`).get()?.n, 2);
});

test("a synchronous serialSync critical section waits for an open serialTx instead of nesting BEGIN (#1075)", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE t (v INTEGER)`);
  const open = serialTx(gateway(db), async (t) => {
    await t.exec(`INSERT INTO t (v) VALUES (1)`);
    await new Promise((r) => setTimeout(r, 10));
  });
  const sync = serialSync(() => {
    db.exec("BEGIN IMMEDIATE");
    db.prepare(`INSERT INTO t (v) VALUES (2)`).run();
    db.exec("COMMIT");
    return 2;
  });
  await open;
  assertEquals(await sync, 2);
  assertEquals(db.prepare(`SELECT v FROM t ORDER BY v`).all().map((r) => Number(r.v)), [1, 2]);
});

test("a failed serialTx rolls back and does not wedge the queue", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE t (v INTEGER)`);
  const failing = serialTx(gateway(db), async (t) => {
    await t.exec(`INSERT INTO t (v) VALUES (1)`);
    throw new Error("boom");
  });
  const ok = serialTx(gateway(db), async (t) => t.exec(`INSERT INTO t (v) VALUES (2)`));
  await failing.then(() => assertEquals("resolved", "rejected"), (e: Error) => assertEquals(e.message, "boom"));
  await ok;
  assertEquals(db.prepare(`SELECT v FROM t`).all().map((r) => r.v), [2]);
});

test("no app/worker code opens a transaction except through serialTx (#1210 class guard)", () => {
  const offenders: string[] = [];
  const SKIP = new Set(["node_modules", "nano-generated", "test", "e2e", ".git"]);
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (SKIP.has(name)) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith("serialTx.ts")) {
        readFileSync(p, "utf8").split("\n").forEach((line, i) => {
          if (/\.tx\s*\(|\[["'`]tx["'`]\]\s*\(/.test(line) && !line.trim().startsWith("//") && !line.trim().startsWith("*")) offenders.push(`${p}:${i + 1}`);
        });
      }
    }
  };
  // Every host .ts in the repo shares the one SQLite connection (#1210 adversarial review).
  walk(".");
  assertEquals([...new Set(offenders)], []);
});

test("PR #1981 review: holdsSerialQueue marks a serialSection body, and readWasCommitted sees an open serialTx", async () => {
  const { holdsSerialQueue, readWasCommitted, serialSection, txStamp } = await import("./serialTx.ts");
  assertEquals(holdsSerialQueue(), false);
  assertEquals(await serialSection(async () => holdsSerialQueue()), true);
  const g = gateway(new DatabaseSync(":memory:"));
  const before = txStamp();
  let inside = true;
  await serialTx(g, async () => {
    inside = readWasCommitted(txStamp());
  });
  assertEquals(inside, false);
  assertEquals(readWasCommitted(before), false);
  assertEquals(readWasCommitted(txStamp()), true);
});
