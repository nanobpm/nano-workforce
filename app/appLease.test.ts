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
  const beats = new Map<string, number>();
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
    async release({ epoch, value }) {
      epochs.set(epoch, { ...value, released: true });
    },
    async startBeat(holder) {
      beats.set(holder, 0);
    },
    async renew(holder, beat) {
      if (!beats.has(holder)) return false;
      beats.set(holder, beat);
      return true;
    },
    beat: async (holder) => (beats.has(holder) ? String(beats.get(holder)) : null),
    async fence(holder) {
      beats.delete(holder);
    },
  };
  /** Another app holds `epoch`. */
  const occupy = (epoch: number, over: Partial<LeaseValue> = {}) => {
    epochs.set(epoch, other(over));
    beats.set(other(over).holder, 1);
  };
  const renewOther = (holder = "other") => void beats.set(holder, (beats.get(holder) ?? 0) + 1);
  return { epochs, beats, store, occupy, renewOther };
}

/** A database's past: which holder ids are its own, and whether it is new or freshly restored. */
function history(mayTakeOver: boolean, ...own: string[]): LeaseHistory & { recorded: string[] } {
  const recorded = [...own];
  return { recorded, mayTakeOver, held: (h) => recorded.includes(h), record: (h) => void recorded.push(h) };
}
const other = (over: Partial<LeaseValue> = {}): LeaseValue => ({ holder: "other", host: "other.example.com", pid: 7, ttlMs: TTL, released: false, ...over });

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
  const { epochs, store, occupy, renewOther } = memoryStore();
  occupy(4);
  const sleep = async () => renewOther();
  await assert.rejects(
    acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep }),
    (e) => e instanceof LeaseRefusedError && /another app is active on this engine: other\.example\.com pid 7 \(lease 4\)/.test(e.message),
  );
  assert.deepEqual([...epochs.keys()], [4]);
  assert.equal(await store.renew("other", 99), true, "and was not fenced");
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
  // A restored backup brings the old holder's id with it, and another machine can have the same host name.
  assert.ok((await waitFor({ host: here, pid: gone }, history(true, "other"))) >= TTL, "restored");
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
  const { epochs, store, renewOther } = memoryStore();
  epochs.set(1, other({ released: true }));
  const start = () => {
    // The loser sees the winner renew.
    const sleep = async () => {
      const top = await store.current();
      if (top) renewOther(top.value.holder);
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

test("the holder stops when another app fences it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = await holder(t);
  await a.pass(2 * TTL);
  assert.equal(a.lease.active(), true, "renewals keep it");
  await a.store.fence(a.epochs.get(1)?.holder ?? "");
  await a.pass(TTL / 2);
  assert.equal(a.lease.active(), false);
  assert.deepEqual([a.lost, a.lapsed], [["another app is taking over, and the engine refuses this one's renewals"], []]);
});

test("a short failure to renew only pauses the holder; one past the TTL ends its lease for good", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = await holder(t);
  const { renew } = a.store;
  const down = () => Promise.reject(new Error("engine unreachable"));
  a.store.renew = down;
  await a.pass((TTL * 3) / 4);
  assert.equal(a.lease.active(), false, "paused");
  assert.deepEqual([a.lost, a.lapsed], [[], []]);
  a.store.renew = renew;
  await a.pass(TTL / 6);
  assert.equal(a.lease.active(), true, "confirmed in time");

  a.store.renew = down;
  await a.pass(TTL + TTL / 3);
  assert.equal(a.lapsed.length, 1, "told once to start over");
  a.store.renew = renew;
  const beat = [...a.beats.values()][0];
  await a.pass(2 * TTL);
  assert.equal(a.lease.active(), false, "a reachable engine does not bring it back");
  assert.equal([...a.beats.values()][0], beat, "it no longer renews");
  assert.deepEqual([...a.epochs.keys()], [1], "nor takes a new one by itself");
  assert.equal(a.lapsed.length, 1);
});

test("setting the system time back while renewals fail does not prolong the lease", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // The shipped clock, driven by its two sources; the system time goes back a minute.
  let ms = 0;
  const hrtime = process.hrtime.bigint();
  t.mock.method(process.hrtime, "bigint", () => hrtime + BigInt(ms) * 1_000_000n);
  t.mock.method(Date, "now", () => 1_000_000_000_000 + ms - (ms > 0 ? 60_000 : 0));
  const { store } = memoryStore();
  const lapsed: string[] = [];
  const lease = await acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, onLapsed: (r) => void lapsed.push(r), log: quiet, sleep: async () => {} });
  store.renew = () => Promise.reject(new Error("engine unreachable"));
  for (; ms < TTL + TTL / 3; ) {
    ms += 500;
    t.mock.timers.tick(500);
    await new Promise<void>((r) => setImmediate(r));
  }
  assert.equal(lease.active(), false);
  assert.equal(lapsed.length, 1);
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
  const { current, renew } = b.store;
  let writes = 0;
  b.store.current = async () => ({ epoch: 1, value: { ...other(), ...b.epochs.get(1) } });
  b.store.renew = (h, n) => {
    writes++;
    return renew(h, n);
  };
  await b.freeze(2 * TTL);
  assert.equal(b.lease.active(), false);
  assert.deepEqual([b.lapsed.length, writes], [1, 0]);
  Object.assign(b.store, { current, renew });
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

test("the lease ends on time although a renewal hangs and nobody asks", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = await holder(t);
  await a.pass(TTL);
  a.store.renew = () => new Promise(() => {});
  await a.pass(TTL / 2);
  assert.equal(a.lapsed.length, 0);
  await a.pass(TTL / 2 + 500);
  assert.deepEqual([a.lapsed.length, a.lost], [1, []]);

  const b = await holder(t);
  await b.lease.release();
  await b.pass(2 * TTL);
  assert.deepEqual([b.lapsed, b.lost], [[], []], "a released lease does not lapse");
});

test("a renewal that lands only after the lease ran out does not keep it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = await holder(t);
  const { renew } = a.store;
  a.store.renew = async (h, n) => {
    a.time.now += 2 * TTL;
    return renew(h, n);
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

const LEASE = "nwf_app_lease_";
/** An engine's REST API whose reads (search and get) show only the epochs up to `visible`. */
function staleEngine(visible: () => number) {
  const vars = new Map<string, string>();
  const calls: string[] = [];
  const shown = (name: string) => vars.has(name) && (!name.startsWith(LEASE) || Number(name.slice(LEASE.length)) <= visible());
  const fetchImpl: typeof fetch = async (url, init) => {
    const path = String(url).split("/").pop() ?? "";
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (path === "search") {
      const from = Number(body.page.after ?? 0);
      const items = [...vars.keys()].filter((n) => n.startsWith(LEASE) && shown(n)).slice(from, from + body.page.limit).map((name) => ({ name }));
      return Response.json({ items, page: { endCursor: items.length > 0 ? String(from + items.length) : null } });
    }
    const name = method === "POST" ? body.name : path;
    if (method === "POST" && vars.has(name)) return new Response("", { status: 409 });
    if (method === "GET" ? !shown(name) : method !== "POST" && !vars.has(name)) return new Response("", { status: 404 });
    if (method === "DELETE") {
      vars.delete(name);
      return new Response(null, { status: 204 });
    }
    if (method !== "GET") vars.set(name, body.value);
    return Response.json({ name, value: vars.get(name) });
  };
  const store = engineLeaseStore({ restAddress: "http://localhost/v2", auth: { strategy: "NONE", headers: async () => ({}) }, fetchImpl });
  const set = (epoch: number, over: Partial<LeaseValue> = {}) => void vars.set(`${LEASE}${epoch}`, JSON.stringify(other(over)));
  const epochs = () => [...vars.keys()].filter((n) => n.startsWith(LEASE)).map((n) => Number(n.slice(LEASE.length)));
  return { vars, calls, store, set, epochs };
}

test("a holder that is alive but looks silent in outdated reads is fenced: the two never work at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, epochs } = staleEngine(() => 9);
  const time = { now: 0 };
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  };
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 500) {
      time.now += 500;
      t.mock.timers.tick(500);
      await flush();
    }
  };
  const lost: string[] = [];
  const opts = { ttlMs: TTL, onLapsed: neverLost, log: quiet, now: () => time.now };
  // The holder never sees the successor's epoch, and the contender never sees a renewal.
  const old = await acquireAppLease({ ...opts, store: { ...store, current: async () => null }, history: history(true), onLost: (r) => void lost.push(r) });
  await pass(TTL);
  const overlaps: number[] = [];
  let slept = 0;
  let fencedAt = 0;
  const next = await acquireAppLease({
    ...opts,
    store: {
      ...store,
      beat: async () => "0",
      fence: async (h) => {
        fencedAt = slept;
        await store.fence(h);
      },
    },
    history: history(true),
    onLost: neverLost,
    sleep: async (ms) => {
      slept += ms;
      await pass(ms);
    },
  });
  if (old.active()) overlaps.push(time.now);
  assert.ok(slept - fencedAt >= TTL, `waited only ${slept - fencedAt} ms after the fence`);
  await pass(3 * TTL);
  if (old.active()) overlaps.push(time.now);
  assert.deepEqual([overlaps, lost.length, next.active(), epochs()], [[], 1, true, [1, 2]]);
  await next.release();
});

test("the previous holder is fenced before the next epoch exists, and a heartbeat is never created twice", async () => {
  const { calls, store, set, vars } = staleEngine(() => 9);
  set(1);
  vars.set("nwf_app_beat_other", "5");
  const started: string[] = [];
  const flaky: LeaseStore = {
    ...store,
    startBeat: async (h) => {
      started.push(h);
      if (started.length === 1) throw new Error("no answer");
      await store.startBeat(h);
    },
  };
  const lease = await acquireAppLease({ store: flaky, history: history(true), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, sleep: async () => {} });
  assert.equal(new Set(started).size, 2, "a new holder id after a failed try");
  const writes = calls.filter((c) => !c.startsWith("GET") && !c.endsWith("search"));
  assert.deepEqual(writes, ["POST global", "DELETE nwf_app_beat_other", "POST global"], "heartbeat, fence, epoch");
  assert.equal(await store.renew("other", 6), false);
  assert.equal(vars.has("nwf_app_beat_other"), false, "a late renewal does not bring it back");
  await lease.release();
});

test("a contender delayed past two takeovers never starts, even while the engine's reads do not show them", async () => {
  let visible = 1;
  const { vars, store, set, epochs } = staleEngine(() => visible);
  set(1, { released: true });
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
    set(3, { holder: "winner" });
    vars.set("nwf_app_beat_winner", String(++beat));
  };
  await assert.rejects(acquireAppLease({ ...opts, store: delayed, sleep }), (e) => e instanceof LeaseRefusedError && /lease 3/.test(e.message));
  assert.deepEqual(epochs(), [1, 2, 3], "no epoch is deleted or used twice");
  await winner?.release();
});

test("a start whose create took too long to answer judges the lease again", async () => {
  const { store, occupy, renewOther } = memoryStore();
  let clock = 0;
  const create = store.create;
  let suspended = false;
  store.create = async (lease) => {
    const ok = await create(lease);
    if (!suspended) {
      suspended = true;
      clock += 10 * TTL; // the machine sleeps, and another app takes over
      occupy(2);
    }
    return ok;
  };
  const sleep = async () => renewOther();
  await assert.rejects(acquireAppLease({ store, history: history(true), ttlMs: TTL, onLost: neverLost, onLapsed: neverLost, log: quiet, now: () => clock, sleep }), LeaseRefusedError);
});

test("the engine store reads every page, and finds a newer lease the search does not show", async () => {
  const { calls, store, set } = staleEngine(() => 999);
  for (let e = 1; e <= 150; e++) set(e, { pid: e });
  assert.equal((await store.current())?.epoch, 150);
  assert.equal((await store.current(148))?.epoch, 150, "walks up from a known one");
  calls.length = 0;
  assert.equal((await store.current(150))?.value.pid, 150);
  assert.deepEqual(calls, ["GET nwf_app_lease_150", "GET nwf_app_lease_151"], "a known one needs no search");
  const hidden = staleEngine(() => 0);
  hidden.set(1);
  assert.equal(await hidden.store.current(), null);
  await assert.rejects(hidden.store.current(1), /not visible yet/);
});
