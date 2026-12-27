// One active app per engine (issue #2041). The clock is simulated, so the races are deterministic.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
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
  const lease = await acquireAppLease({ store, history: db, ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep });
  assert.equal(lease.active(), true);
  assert.deepEqual([...epochs.keys()], [1]);
  await lease.release();
  assert.equal(epochs.get(1)?.released, true);
  const next = await acquireAppLease({ store, history: history(false, ...db.recorded), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep });
  assert.equal(slept, 0);
  assert.equal((await store.current())?.epoch, 2);
  await next.release();
});

test("a second app is refused while the first one renews", async () => {
  const { epochs, store } = memoryStore();
  epochs.set(4, other());
  const sleep = async () => void epochs.set(4, other({ beat: (epochs.get(4)?.beat ?? 0) + 1 }));
  await assert.rejects(
    acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep }),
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
  const lease = await acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep: async (ms) => void (slept += ms) });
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
    const lease = await acquireAppLease({ store, history: db, ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep: async (ms) => void (slept += ms) });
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
  const lease = await acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep: async (ms) => void (slept += ms) });
  assert.ok(slept >= 5 * TTL, `waited ${slept} ms`);
  await lease.release();
});

test("an out-of-date database is refused even when no other app is running", async () => {
  for (const released of [true, false]) {
    const { epochs, store } = memoryStore();
    epochs.set(2, other({ released }));
    await assert.rejects(
      acquireAppLease({ store, history: history(false, "mine-from-before"), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep: async () => {} }),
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
    return acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep });
  };
  const results = await Promise.allSettled([start(), start()]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  for (const r of results) if (r.status === "fulfilled") await r.value.release();
});

/** A holder on a simulated clock. `pass` lets time go by with the app running; `freeze` without. */
async function holder(t: TestContext, engine = memoryStore(), db: LeaseHistory = history(true)) {
  const time = { now: 0 };
  const lost: string[] = [];
  const lapsed: string[] = [];
  const events = { onLost: (r: string) => void lost.push(r), onLapsed: (r: string) => void lapsed.push(r) };
  const lease = await acquireAppLease({ store: engine.store, history: db, ttlMs: TTL, ...events, log: quiet, now: () => time.now, sleep: async () => {} });
  const flush = () => new Promise<void>((r) => setImmediate(r));
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 500) {
      time.now += 500;
      t.mock.timers.tick(500);
      await flush();
    }
  };
  const freeze = async (ms: number) => {
    time.now += ms;
    t.mock.timers.tick(TTL / 3);
    await flush();
  };
  return { ...engine, time, lost, lapsed, lease, pass, freeze };
}

test("the holder stops when a higher epoch appears", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = await holder(t);
  await a.pass(2 * TTL);
  assert.equal(a.lease.active(), true, "renewals keep it");
  a.epochs.set(2, other());
  await a.pass(TTL / 2);
  assert.equal(a.lease.active(), false);
  assert.deepEqual([a.lost, a.lapsed], [["other.example.com pid 7 (lease 2) has taken over"], []]);
});

test("a short failure to renew only pauses the holder; one past the TTL ends its lease for good", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = await holder(t);
  const { update } = a.store;
  const down = () => Promise.reject(new Error("engine unreachable"));
  a.store.update = down;
  await a.pass((TTL * 3) / 4);
  assert.equal(a.lease.active(), false, "paused");
  assert.deepEqual([a.lost, a.lapsed], [[], []]);
  a.store.update = update;
  await a.pass(TTL / 6);
  assert.equal(a.lease.active(), true, "confirmed in time");

  a.store.update = down;
  await a.pass(TTL + TTL / 3);
  assert.equal(a.lapsed.length, 1, "told once to start over");
  a.store.update = update;
  const beat = a.epochs.get(1)?.beat;
  await a.pass(2 * TTL);
  assert.equal(a.lease.active(), false, "a reachable engine does not bring it back");
  assert.equal(a.epochs.get(1)?.beat, beat, "it no longer writes to its old epoch");
  assert.deepEqual([...a.epochs.keys()], [1], "nor takes a new one by itself");
  assert.equal(a.lapsed.length, 1);
});

test("a frozen holder stops when it wakes, and only the start-up path can give it a new epoch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // The first thing to run after the freeze may be a poller, before any renewal.
  const a = await holder(t);
  a.time.now += 2 * TTL;
  assert.equal(a.lease.active(), false);
  assert.equal(a.lapsed.length, 1);

  // Replaced meanwhile, while the engine's reads still show only the old epoch and accept writes to it.
  const db = history(true);
  const b = await holder(t, memoryStore(), db);
  b.epochs.set(2, other());
  const { current, update } = b.store;
  let writes = 0;
  b.store.current = async () => ({ epoch: 1, value: { ...other(), ...b.epochs.get(1) } });
  b.store.update = (l) => {
    writes++;
    return update(l);
  };
  await b.freeze(2 * TTL);
  assert.equal(b.lease.active(), false);
  assert.deepEqual([b.lapsed.length, writes], [1, 0]);
  Object.assign(b.store, { current, update });
  const again = (mayTakeOver: boolean, engine: ReturnType<typeof memoryStore>, own: string[]) =>
    acquireAppLease({ store: engine.store, history: history(mayTakeOver, ...own), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep: async () => {} });
  await assert.rejects(again(false, b, db.recorded), /this database is out of date/, "the start-up path sees the successor");

  // Nobody took over: starting over wins the next epoch.
  const own = history(true);
  const c = await holder(t, memoryStore(), own);
  await c.freeze(2 * TTL);
  assert.equal(c.lapsed.length, 1);
  const next = await again(false, c, own.recorded);
  assert.deepEqual([...c.epochs.keys()], [1, 2]);
  await next.release();
});

test("a renewal that lands only after the lease ran out does not keep it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = await holder(t);
  const { update } = a.store;
  a.store.update = async (l) => {
    a.time.now += 2 * TTL;
    return update(l);
  };
  await a.freeze(TTL / 3);
  assert.equal(a.lease.active(), false);
  assert.equal(a.lapsed.length, 1);
  assert.deepEqual(a.lost, []);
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
    return acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep: async () => {} });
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

/** An engine's REST API whose reads (search and get) show only the epochs up to `visible`. */
function staleEngine(visible: () => number) {
  const vars = new Map<number, string>();
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const name = String(url).split("/").pop() ?? "";
    const method = init?.method ?? "GET";
    calls.push(`${method} ${name}`);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (name === "search") {
      const from = Number(body.page.after ?? 0);
      const items = [...vars.keys()].filter((e) => e <= visible()).slice(from, from + body.page.limit).map((e) => ({ name: `nwf_app_lease_${e}` }));
      return Response.json({ items, page: { endCursor: items.length > 0 ? String(from + items.length) : null } });
    }
    const epoch = Number((method === "POST" ? body.name : name).replace("nwf_app_lease_", ""));
    if (method === "POST" && vars.has(epoch)) return new Response("", { status: 409 });
    if (method !== "POST" && (!vars.has(epoch) || (method === "GET" && epoch > visible()))) return new Response("", { status: 404 });
    if (method === "DELETE") vars.delete(epoch);
    else if (method !== "GET") vars.set(epoch, body.value);
    return Response.json({ name, value: vars.get(epoch) });
  };
  const store = engineLeaseStore({ restAddress: "http://localhost/v2", auth: { strategy: "NONE", headers: async () => ({}) }, fetchImpl });
  return { vars, calls, store };
}

test("a contender delayed past two takeovers never starts, even while the engine's reads do not show them", async () => {
  let visible = 1;
  const { vars, store } = staleEngine(() => visible);
  vars.set(1, JSON.stringify(other({ released: true })));
  const opts = { history: history(true), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep: async () => {} };
  const create = store.create;
  let winner: Awaited<ReturnType<typeof acquireAppLease>> | undefined;
  let beat = 1;
  const delayed: LeaseStore = {
    ...store,
    // Between its read of released epoch 1 and its create of 2, two other apps start, one after the other.
    create: async (lease) => {
      if (!winner) {
        visible = 9;
        await (await acquireAppLease({ ...opts, store })).release();
        winner = await acquireAppLease({ ...opts, store });
        visible = 1;
      }
      return await create(lease);
    },
  };
  const sleep = async () => {
    visible = 9; // the reads catch up, and the winner renews
    vars.set(3, JSON.stringify(other({ holder: "winner", beat: ++beat })));
  };
  await assert.rejects(acquireAppLease({ ...opts, store: delayed, sleep }), (e) => e instanceof LeaseRefusedError && /lease 3/.test(e.message));
  assert.deepEqual([...vars.keys()], [1, 2, 3], "no epoch is deleted or used twice");
  await winner?.release();
});

test("a start whose create took too long to answer judges the lease again", async () => {
  const { epochs, store } = memoryStore();
  let clock = 0;
  const create = store.create;
  let suspended = false;
  store.create = async (lease) => {
    const ok = await create(lease);
    if (!suspended) {
      suspended = true;
      clock += 10 * TTL; // the machine sleeps, and another app takes over
      epochs.set(2, other());
    }
    return ok;
  };
  const sleep = async () => void epochs.set(2, other({ beat: (epochs.get(2)?.beat ?? 0) + 1 }));
  await assert.rejects(acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, now: () => clock, sleep }), LeaseRefusedError);
});

test("the engine store reads every page, and finds a newer lease the search does not show", async () => {
  const { vars, calls, store } = staleEngine(() => 999);
  for (let e = 1; e <= 150; e++) vars.set(e, JSON.stringify(other({ beat: e })));
  assert.equal((await store.current())?.epoch, 150);
  assert.equal((await store.current(148))?.epoch, 150, "walks up from a known one");
  calls.length = 0;
  assert.equal((await store.current(150))?.value.beat, 150);
  assert.deepEqual(calls, ["GET nwf_app_lease_150", "GET nwf_app_lease_151"], "a renewal does not search");
  const hidden = staleEngine(() => 0);
  hidden.vars.set(1, JSON.stringify(other()));
  assert.equal(await hidden.store.current(), null);
  await assert.rejects(hidden.store.current(1), /not visible yet/);
});
