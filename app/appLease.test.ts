// One active app per engine (issue #2041). The clock is simulated, so the races are deterministic.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { acquireAppLease, appLeaseTtlMs, databaseLeaseHistory, engineLeaseStore, type LeaseHistory, LeaseRefusedError, type LeaseStore, type LeaseValue, NO_LEASE } from "./appLease.ts";

const TTL = 6_000;
const quiet = { info() {}, warn() {} };
const neverLost = (reason: string) => assert.fail(`lost: ${reason}`);

/** An engine's cluster variables in memory. */
function memoryStore() {
  const epochs = new Map<number, LeaseValue>();
  const store: LeaseStore = {
    async current() {
      const top = Math.max(0, ...epochs.keys());
      const value = epochs.get(top);
      return value ? { epoch: top, value: { ...value } } : null;
    },
    async create({ epoch, value }) {
      if (epochs.has(epoch)) return false;
      epochs.set(epoch, { ...value });
      return true;
    },
    async update({ epoch, value }) {
      if (!epochs.has(epoch)) return false;
      epochs.set(epoch, { ...value });
      return true;
    },
    async prune(epoch) {
      for (const e of [...epochs.keys()]) if (e < epoch) epochs.delete(e);
    },
  };
  return { epochs, store };
}

/** A database's past: which holder ids are its own, and whether it is new or freshly restored. */
function history(mayTakeOver: boolean, ...own: string[]): LeaseHistory & { recorded: string[] } {
  const recorded = [...own];
  return { recorded, mayTakeOver, held: (h) => recorded.includes(h), record: (h) => void recorded.push(h) };
}
const other = (over: Partial<LeaseValue> = {}): LeaseValue => ({ holder: "other", host: "other.example.com", pid: 7, ttlMs: TTL, beat: 1, released: false, ...over });

test("the first app takes the lease at once, and a release lets the next one in without a wait", async () => {
  const { epochs, store } = memoryStore();
  const db = history(true);
  let slept = 0;
  const sleep = async (ms: number) => void (slept += ms);
  const lease = await acquireAppLease({ store, history: db, ttlMs: TTL, onLost: neverLost, log: quiet, sleep });
  assert.equal(lease.active(), true);
  assert.deepEqual([...epochs.keys()], [1]);
  await lease.release();
  assert.equal(epochs.get(1)?.released, true);
  const next = await acquireAppLease({ store, history: history(false, ...db.recorded), ttlMs: TTL, onLost: neverLost, log: quiet, sleep });
  assert.equal(slept, 0);
  assert.equal((await store.current())?.epoch, 2);
  await next.release();
});

test("a second app is refused while the first one renews", async () => {
  const { epochs, store } = memoryStore();
  epochs.set(4, other());
  const sleep = async () => void epochs.set(4, other({ beat: (epochs.get(4)?.beat ?? 0) + 1 }));
  await assert.rejects(
    acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, log: quiet, sleep }),
    (e) => e instanceof LeaseRefusedError && /another app is active on this engine: other\.example\.com pid 7 \(lease 4\)/.test(e.message),
  );
  assert.deepEqual([...epochs.keys()], [4]);
});

test("a silent holder is taken over only after a full TTL without a change", async () => {
  const { epochs, store } = memoryStore();
  epochs.set(1, other());
  let slept = 0;
  let takenAt: number | undefined;
  const create = store.create;
  store.create = (l) => {
    takenAt = slept;
    return create(l);
  };
  const lease = await acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, log: quiet, sleep: async (ms) => void (slept += ms) });
  assert.ok(takenAt !== undefined && takenAt >= TTL, `took over after ${takenAt} ms`);
  await lease.release();
});

test("a restart after a hard stop does not wait: same database, same machine, process gone", async () => {
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const here = hostname();
  const waitFor = async (value: Partial<LeaseValue>, db: LeaseHistory) => {
    const { epochs, store } = memoryStore();
    epochs.set(1, other(value));
    let slept = 0;
    const lease = await acquireAppLease({ store, history: db, ttlMs: TTL, onLost: neverLost, log: quiet, sleep: async (ms) => void (slept += ms) });
    await lease.release();
    return slept;
  };
  assert.equal(await waitFor({ host: here, pid: gone }, history(false, "other")), 0);
  // Any doubt means the full wait.
  assert.ok((await waitFor({ host: here, pid: process.pid }, history(false, "other"))) >= TTL, "still running");
  assert.ok((await waitFor({ host: "other.example.com", pid: gone }, history(false, "other"))) >= TTL, "another machine");
  assert.ok((await waitFor({ host: here, pid: gone }, history(true))) >= TTL, "another database");
});

test("the longer of the two TTLs counts", async () => {
  const { epochs, store } = memoryStore();
  epochs.set(1, other({ ttlMs: 5 * TTL }));
  let slept = 0;
  const lease = await acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, log: quiet, sleep: async (ms) => void (slept += ms) });
  assert.ok(slept >= 5 * TTL, `waited ${slept} ms`);
  await lease.release();
});

test("an out-of-date database is refused even when no other app is running", async () => {
  for (const released of [true, false]) {
    const { epochs, store } = memoryStore();
    epochs.set(2, other({ released }));
    await assert.rejects(
      acquireAppLease({ store, history: history(false, "mine-from-before"), ttlMs: TTL, onLost: neverLost, log: quiet, sleep: async () => {} }),
      (e) => e instanceof LeaseRefusedError && /this database is out of date/.test(e.message),
    );
  }
});

test("of two apps that start together, one gets the lease", async () => {
  const { epochs, store } = memoryStore();
  epochs.set(1, other({ released: true }));
  const start = () => {
    // The loser sees the winner renew.
    const sleep = async () => {
      const top = await store.current();
      if (top) await store.update({ ...top, value: { ...top.value, beat: top.value.beat + 1 } });
    };
    return acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, log: quiet, sleep });
  };
  const results = await Promise.allSettled([start(), start()]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  for (const r of results) if (r.status === "fulfilled") await r.value.release();
});

test("the holder stops when a higher epoch appears, and pauses while it cannot confirm its lease", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const { epochs, store } = memoryStore();
  let clock = 0;
  const lost: string[] = [];
  const lease = await acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: (r) => void lost.push(r), log: quiet, now: () => clock, sleep: async () => {} });
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 500) {
      clock += 500;
      t.mock.timers.tick(500);
      await flush();
    }
  };

  await pass(2 * TTL);
  assert.equal(lease.active(), true, "renewals keep it");

  const update = store.update;
  store.update = () => Promise.reject(new Error("engine unreachable"));
  await pass(TTL);
  assert.equal(lease.active(), false, "unconfirmed: paused");
  assert.deepEqual(lost, [], "but not lost");
  store.update = update;
  await pass(TTL);
  assert.equal(lease.active(), true, "confirmed again");

  epochs.set(2, other());
  await pass(TTL);
  assert.equal(lease.active(), false);
  assert.deepEqual(lost, ["other.example.com pid 7 (lease 2) has taken over"]);
});

test("the database remembers its holder ids; a new or freshly restored one may take over", () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-lease-"));
  try {
    const path = join(dir, "app.db");
    assert.equal(databaseLeaseHistory(path).mayTakeOver, true, "no database yet");
    databaseLeaseHistory(path).record("a");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE _urban_migrations (name TEXT)");
    let h = databaseLeaseHistory(path);
    assert.deepEqual([h.held("a"), h.held("b"), h.mayTakeOver], [true, false, false]);
    db.exec("CREATE TABLE app_restores (caught_up_at TEXT); INSERT INTO app_restores VALUES (NULL)");
    assert.equal(databaseLeaseHistory(path).mayTakeOver, true, "restored");
    db.exec("UPDATE app_restores SET caught_up_at = 'now'");
    h = databaseLeaseHistory(path);
    assert.equal(h.mayTakeOver, false, "caught up");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an engine without cluster variables runs without a lease; one that errors is waited for", async () => {
  const run = (statuses: number[]) => {
    const vars = new Map<string, unknown>();
    const fetchImpl: typeof fetch = async (url, init) => {
      const status = statuses.shift() ?? 200;
      if (status !== 200) return new Response("", { status });
      const path = String(url);
      if (init?.method === "POST" && path.endsWith("/search")) return Response.json({ items: [...vars].map(([name, value]) => ({ name, value })) });
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (init?.method === "POST") vars.set(body.name, body.value);
      const name = path.split("/").pop() ?? "";
      if (init?.method === "PUT") vars.set(name, body.value);
      return Response.json(vars.has(name) ? { name, value: vars.get(name) } : {});
    };
    const store = engineLeaseStore({ restAddress: "http://localhost/v2", auth: { strategy: "NONE", headers: async () => ({}) }, fetchImpl });
    return acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, log: quiet, sleep: async () => {} });
  };
  assert.equal(await run([404]), NO_LEASE);
  const lease = await run([503, 503, 200]);
  assert.notEqual(lease, NO_LEASE);
  assert.equal(lease.active(), true);
  await lease.release();
  await assert.rejects(run([401]), /engine answered 401/);
});

test("NANO_APP_LEASE_TTL_MS: 0 turns the lease off, nonsense is refused", () => {
  const saved = process.env.NANO_APP_LEASE_TTL_MS;
  try {
    for (const [raw, want] of [["0", 0], ["5000", 5_000]] as const) {
      process.env.NANO_APP_LEASE_TTL_MS = raw;
      assert.equal(appLeaseTtlMs(), want);
    }
    for (const raw of ["999", "-1", "soon", "1500.5"]) {
      process.env.NANO_APP_LEASE_TTL_MS = raw;
      assert.throws(() => appLeaseTtlMs(), /NANO_APP_LEASE_TTL_MS/, raw);
    }
  } finally {
    if (saved === undefined) delete process.env.NANO_APP_LEASE_TTL_MS;
    else process.env.NANO_APP_LEASE_TTL_MS = saved;
  }
});

test("a contender delayed past a takeover never starts on the pruned epoch it recreates", async () => {
  const { epochs, store } = memoryStore();
  epochs.set(1, other({ released: true }));
  const create = store.create;
  let raced = false;
  // Between its read of released epoch 1 and its create of 2, another app takes 3 and prunes 2.
  store.create = async (lease) => {
    if (!raced) {
      raced = true;
      epochs.clear();
      epochs.set(3, other({ holder: "winner", beat: 1 }));
    }
    return await create(lease);
  };
  const sleep = async () => void epochs.set(3, other({ holder: "winner", beat: (epochs.get(3)?.beat ?? 0) + 1 }));
  await assert.rejects(
    acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, log: quiet, sleep }),
    (e) => e instanceof LeaseRefusedError && /lease 3/.test(e.message),
  );
  assert.equal((await store.current())?.value.holder, "winner");
});

test("the engine store reads every page, and never answers from a search result whose lease is gone", async () => {
  const live = new Map<number, LeaseValue>();
  for (let e = 1; e <= 150; e++) live.set(e, other({ beat: e }));
  const stale = new Map(live);
  const deleted: string[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const name = String(url).split("/").pop() ?? "";
    if (name === "search") {
      const { page } = JSON.parse(String(init?.body));
      const from = Number(page.after ?? 0);
      const items = [...stale].slice(from, from + page.limit).map(([e, v]) => ({ name: `nwf_app_lease_${e}`, value: JSON.stringify(v) }));
      return Response.json({ items, page: { endCursor: items.length > 0 ? String(from + items.length) : null } });
    }
    if (init?.method === "DELETE") deleted.push(name);
    const value = live.get(Number(name.replace("nwf_app_lease_", "")));
    return value ? Response.json({ name, value: JSON.stringify(value) }) : new Response("", { status: 404 });
  };
  const store = engineLeaseStore({ restAddress: "http://localhost/v2", auth: { strategy: "NONE", headers: async () => ({}) }, fetchImpl });
  assert.equal((await store.current())?.epoch, 150);
  await store.prune(150);
  assert.equal(deleted.length, 149);
  live.delete(150);
  await assert.rejects(store.current(), /superseded/);
});
