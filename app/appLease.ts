// nano-workforce — one active app per engine (issue #2041).
//
// Two apps with separate databases on one engine split its jobs between them: each database sees part
// of every run, and both apps act on GitHub. So the app takes a lease on the ENGINE, the one thing both
// share, before it deploys anything or activates a job.
//
// The lease is a series of global cluster variables `nwf_app_lease_<epoch>`. The highest epoch is the
// lease. Creating a variable is atomic on the engine (409 when it exists), so exactly one contender wins
// each epoch.
//
// The epochs are NEVER deleted, and a contender only ever creates the one after an epoch it has read. So a
// create that succeeds proves that no higher epoch exists, however old the contender's read was. That matters
// because the engine's reads (search and get) are eventually consistent: no read could prove it. The cost is
// one small variable per start of the app.
//
// Reads cannot prove that a holder is dead either, so a takeover FENCES it. The heartbeat is a variable of its
// own, `nwf_app_beat_<holder>`, created once, before the holder's epoch. A contender deletes it before it creates
// the next epoch. An update of a deleted variable fails (404) and never recreates it, so from then on the
// engine itself refuses every renewal of the old holder, whatever either app reads:
//
//     epoch n+1 exists  =>  the heartbeat of epoch n is gone  =>  holder n can no longer confirm its lease
//
//   - The holder updates its heartbeat every third of the TTL. That is the only thing that confirms its lease. If
//     it is refused, or not confirmed for a TTL, the holder stops, and starts over like any contender.
//   - A contender takes over only a released lease, or one whose heartbeat it has itself seen unchanged for a full
//     TTL. After the fence it waits another full TTL before it works: by then the old holder has stopped, even if
//     it was alive all along and only the reads were old. Clocks are never compared between machines.
//     The exception is a restart on the same machine and database whose old process is gone.
//   - A database that was not the last one to hold the lease is refused (`LeaseRefusedError`) unless it is
//     new or freshly restored: it is out of date, and it would pick up the runs where it left off.
//
// A holder also pauses its pollers once its lease is unconfirmed for two thirds of the TTL. See docs/recovery.md.

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { readEnvOr } from "./contracts.ts";
import { type EngineAuth, engineFetch } from "./engineAuth.ts";

const PREFIX = "nwf_app_lease_";
const beatName = (holder: string): string => `nwf_app_beat_${holder.replace(/[^A-Za-z0-9]/g, "")}`;
const REQUEST_TIMEOUT_MS = 5_000;
const HOLDERS_DDL = "CREATE TABLE IF NOT EXISTS app_lease_holders (holder TEXT PRIMARY KEY, created_at TEXT NOT NULL)";

/** The configured TTL; 0 means the operator turned the lease off. */
export function appLeaseTtlMs(): number {
  const raw = readEnvOr("NANO_APP_LEASE_TTL_MS");
  const ms = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(ms) || (ms !== 0 && ms < 1_000)) {
    throw new Error(`NANO_APP_LEASE_TTL_MS must be 0 or a whole number of at least 1000, got "${raw}"`);
  }
  return ms;
}

export interface LeaseValue {
  /** Unique per attempt to take the lease; names its heartbeat variable. */
  holder: string;
  /** The machine and process that hold it, for the operator and for `processIsGone`. */
  host: string;
  pid: number;
  ttlMs: number;
  released: boolean;
}

interface Lease {
  epoch: number;
  value: LeaseValue;
}

/** Another app holds the lease, or this database is out of date. Not retryable by waiting. */
export class LeaseRefusedError extends Error {
  override readonly name = "LeaseRefusedError";
}

class LeaseHttpError extends Error {
  readonly status: number;
  constructor(op: string, status: number) {
    super(`engine answered ${status} to ${op}`);
    this.status = status;
  }
}

/** The engine's cluster-variable API, as far as the lease needs it. */
export interface LeaseStore {
  /** The highest visible epoch, or null. It may be out of date. `known` is an epoch that exists, to start
   *  from it instead of searching. Throws `LeaseHttpError` 404 when the engine has no cluster variables. */
  current(known?: number): Promise<Lease | null>;
  /** Atomic. False when the epoch already exists. */
  create(lease: Lease): Promise<boolean>;
  /** Mark the holder's own epoch as released. */
  release(lease: Lease): Promise<void>;
  /** Create a holder's heartbeat. Only ever tried once per holder: a retry that lands late could undo a fence. */
  startBeat(holder: string): Promise<void>;
  /** Atomic. False when the heartbeat was fenced: this holder can never renew again. */
  renew(holder: string, beat: number): Promise<boolean>;
  /** The last visible heartbeat, possibly out of date. Null when there is none, or none visible yet. */
  beat(holder: string): Promise<string | null>;
  /** Atomic: delete the heartbeat, so the engine refuses every later renewal. Repeatable. */
  fence(holder: string): Promise<void>;
}

function parseValue(raw: unknown): LeaseValue | null {
  try {
    let v: unknown = raw;
    // The engine returns a variable's value as JSON text, and ours is itself a JSON string.
    for (let i = 0; i < 2 && typeof v === "string"; i++) v = JSON.parse(v);
    if (typeof v !== "object" || v === null) return null;
    const { holder, host, pid, ttlMs, released } = Object.fromEntries(Object.entries(v));
    if (typeof holder !== "string" || typeof ttlMs !== "number") return null;
    return { holder, host: typeof host === "string" ? host : "", pid: typeof pid === "number" ? pid : 0, ttlMs, released: released === true };
  } catch {
    return null;
  }
}

export function engineLeaseStore(rest: { restAddress: string; auth?: EngineAuth; fetchImpl?: typeof fetch }): LeaseStore {
  const base = rest.restAddress.replace(/\/+$/, "");
  const call = (method: string, path: string, body?: unknown): Promise<Response> =>
    engineFetch(
      `${base}${path}`,
      {
        method,
        headers: { accept: "application/json", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
      { auth: rest.auth, fetchImpl: rest.fetchImpl },
    );
  const list = async (): Promise<number[]> => {
    const epochs: number[] = [];
    // Every page: there is one epoch per start of the app, and the newest one is the lease.
    const seen = new Set<string>();
    for (let after: string | undefined; ; ) {
      const res = await call("POST", "/cluster-variables/search", { filter: { name: { $like: `${PREFIX}*` } }, page: { limit: 100, ...(after ? { after } : {}) } });
      if (!res.ok) throw new LeaseHttpError("the lease search", res.status);
      const body: { items?: unknown; page?: { endCursor?: unknown } } | null = await res.json();
      const items: { name?: unknown }[] = Array.isArray(body?.items) ? body.items : [];
      for (const it of items) {
        const m = /^nwf_app_lease_(\d+)$/.exec(String(it.name ?? ""));
        if (m) epochs.push(Number(m[1]));
      }
      const next = body?.page?.endCursor;
      if (items.length === 0 || typeof next !== "string" || next === "") return epochs;
      if (seen.has(next)) throw new Error("the lease search repeats a page");
      seen.add(next);
      after = next;
    }
  };
  /** Null when the epoch does not exist, or is not visible yet. */
  const read = async (epoch: number): Promise<LeaseValue | null> => {
    const res = await call("GET", `/cluster-variables/global/${PREFIX}${epoch}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new LeaseHttpError("the lease read", res.status);
    const body: unknown = await res.json();
    const value = parseValue(typeof body === "object" && body !== null && "value" in body ? body.value : null);
    if (!value) throw new Error(`the engine's app lease ${PREFIX}${epoch} is not readable`);
    return value;
  };
  return {
    async current(known = 0) {
      let epoch = known > 0 ? known : Math.max(0, ...(await list()));
      if (epoch === 0) return null;
      let value = await read(epoch);
      // Reads are eventually consistent. Not a `LeaseHttpError`, so callers read again instead of giving up.
      if (!value) throw new Error(`the app lease ${PREFIX}${epoch} is not visible yet`);
      // The epochs have no gaps, so walking up finds what the search does not show yet.
      for (let next = await read(epoch + 1); next; next = await read(epoch + 1)) {
        epoch += 1;
        value = next;
      }
      return { epoch, value };
    },
    async create({ epoch, value }) {
      const res = await call("POST", "/cluster-variables/global", { name: `${PREFIX}${epoch}`, value: JSON.stringify(value) });
      if (res.status === 409) return false;
      if (!res.ok) throw new LeaseHttpError("the lease create", res.status);
      return true;
    },
    async release({ epoch, value }) {
      const res = await call("PUT", `/cluster-variables/global/${PREFIX}${epoch}`, { value: JSON.stringify({ ...value, released: true }) });
      if (!res.ok) throw new LeaseHttpError("the lease release", res.status);
    },
    async startBeat(holder) {
      const res = await call("POST", "/cluster-variables/global", { name: beatName(holder), value: "0" });
      if (!res.ok) throw new LeaseHttpError("the first heartbeat", res.status);
    },
    async renew(holder, beat) {
      const res = await call("PUT", `/cluster-variables/global/${beatName(holder)}`, { value: String(beat) });
      if (res.status === 404) return false;
      if (!res.ok) throw new LeaseHttpError("the lease renewal", res.status);
      return true;
    },
    async beat(holder) {
      const res = await call("GET", `/cluster-variables/global/${beatName(holder)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new LeaseHttpError("the heartbeat read", res.status);
      const body: unknown = await res.json();
      return typeof body === "object" && body !== null && "value" in body ? JSON.stringify(body.value) : null;
    },
    async fence(holder) {
      const res = await call("DELETE", `/cluster-variables/global/${beatName(holder)}`);
      if (!res.ok && res.status !== 404) throw new LeaseHttpError("the takeover", res.status);
    },
  };
}

/** What the app database says about its past leases. */
export interface LeaseHistory {
  /** The holder id belongs to this database. */
  held(holder: string): boolean;
  /** New, or restored and not caught up yet: it may take over from a different database. */
  mayTakeOver: boolean;
  /** Record a holder id BEFORE it is used, so a crash can never make this database look out of date. */
  record(holder: string): void;
}

/** Runs before urban opens (and migrates) the database, hence its own short-lived connections. */
export function databaseLeaseHistory(path: string): LeaseHistory {
  const has = (db: DatabaseSync, table: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
  const held = new Set<string>();
  let mayTakeOver = true;
  if (path !== ":memory:" && existsSync(path)) {
    const db = new DatabaseSync(path, { timeout: 30_000 });
    try {
      const restored = has(db, "app_restores") && db.prepare("SELECT 1 FROM app_restores WHERE caught_up_at IS NULL").get() !== undefined;
      mayTakeOver = restored || !has(db, "_urban_migrations");
      if (has(db, "app_lease_holders")) {
        for (const r of db.prepare("SELECT holder FROM app_lease_holders").all()) held.add(String(r.holder));
      }
    } finally {
      db.close();
    }
  }
  return {
    held: (holder) => held.has(holder),
    mayTakeOver,
    record(holder) {
      held.add(holder);
      if (path === ":memory:") return;
      const db = new DatabaseSync(path, { timeout: 30_000 });
      try {
        db.exec(HOLDERS_DDL);
        db.prepare("INSERT OR IGNORE INTO app_lease_holders (holder, created_at) VALUES (?, ?)").run(holder, new Date().toISOString());
      } finally {
        db.close();
      }
    },
  };
}

export interface AppLease {
  /** False while the lease is unconfirmed or lost: start no new work. */
  active(): boolean;
  /** Stop renewing and let the next app in at once. */
  release(): Promise<void>;
}

/** The lease of an app that runs without one (opted out, or the engine cannot store it). */
export const NO_LEASE: AppLease = { active: () => true, release: () => Promise.resolve() };

export interface AcquireOptions {
  store: LeaseStore;
  history: LeaseHistory;
  ttlMs: number;
  /** Called once when another app has taken over. The app must stop. */
  onLost: (reason: string) => void;
  /** Called once when the lease ran out unconfirmed. The app must stop its pollers and workers at once, and
   *  may only go on by starting over: `acquireAppLease` then wins a new epoch or is refused. */
  onLapsed: (reason: string) => void;
  log: { info(m: string): void; warn(m: string): void };
  /** Milliseconds on a clock that never goes back; {@link leaseClock} by default. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const hrtimeMs = (): number => Number(process.hrtime.bigint()) / 1e6;
const clockStart = { hrtime: hrtimeMs(), uptime: uptime() };

/** Milliseconds since this process started, for the lease's deadlines. Setting the system time does not move it,
 *  and it counts the time the machine was suspended. On Linux `hrtime` stops during a suspend, but the uptime
 *  goes on. Elsewhere `hrtime` itself goes on, and the uptime may only have whole seconds. */
export function leaseClock(): number {
  const running = hrtimeMs() - clockStart.hrtime;
  return process.platform === "linux" ? Math.max(running, (uptime() - clockStart.uptime) * 1000) : running;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const describe = (l: Lease): string => `${l.value.host || l.value.holder} pid ${l.value.pid} (lease ${l.epoch})`;

/** Whether the holder ran on this machine and its process no longer exists. False when in doubt. */
export function processIsGone(v: Pick<LeaseValue, "host" | "pid">): boolean {
  if (v.host !== hostname() || !Number.isInteger(v.pid) || v.pid <= 0) return false;
  try {
    process.kill(v.pid, 0); // signal 0 only checks that the process exists
    return false;
  } catch (err) {
    return err instanceof Error && "code" in err && err.code === "ESRCH";
  }
}

/** Replace this process by a fresh start of the same command. Where the platform cannot, exit: the supervisor
 *  starts the app again. */
export function restartProcess(): never {
  try {
    process.execve?.(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], process.env);
  } catch (err) {
    console.error(`could not restart in place (${message(err)}); exiting`);
  }
  process.exit(1);
}

/** Become the one active app, or throw. Resolves once it is safe to deploy and activate jobs. */
export async function acquireAppLease(opts: AcquireOptions): Promise<AppLease> {
  const { store, history, ttlMs, log } = opts;
  const now = opts.now ?? leaseClock;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const step = Math.max(10, Math.floor(ttlMs / 6));
  let mine: LeaseValue = { holder: "", host: hostname(), pid: process.pid, ttlMs, released: false };

  /** Retry what the engine may recover from; a refusal or missing feature is final. */
  const patiently = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    for (let warned = false; ; warned = true) {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof LeaseHttpError && err.status < 500 && err.status !== 408 && err.status !== 429) throw err;
        if (!warned) log.warn(`app lease: cannot ${what} yet (${message(err)}); retrying`);
        await sleep(step);
      }
    }
  };

  let epoch = 0;
  /** An epoch known to exist, so a stale search cannot send the contender back to an older one. */
  let known = 0;
  let confirmedAt = 0;
  /** How long a holder that was fenced without having released may still believe in its lease. */
  let waitOutHolder = 0;
  try {
    for (;;) {
      const seen = await patiently("read the lease", () => store.current(known));
      known = seen?.epoch ?? 0;
      if (seen && !history.held(seen.value.holder) && !history.mayTakeOver) {
        throw new LeaseRefusedError(
          `this database is out of date: ${describe(seen)} has run against this engine with another database since. ` +
            "Keep this app stopped. To make this database the active one anyway, stop the other app, then back this one up and restore it (docs/recovery.md).",
        );
      }
      let window = 0;
      // A restart after a crash or a hard stop: same database, same machine, and the process is gone.
      // Never for a restored database: its holder ids came with the backup, so they say nothing about this
      // machine, and another one can have the same host name while its app still runs.
      const ownCrash = seen !== null && !history.mayTakeOver && history.held(seen.value.holder) && processIsGone(seen.value);
      if (seen && !seen.value.released && !ownCrash) {
        log.info(`app lease: held by ${describe(seen)}; checking whether it is alive`);
        window = Math.max(ttlMs, seen.value.ttlMs);
        let last = seen;
        let beat = await patiently("read the lease", () => store.beat(last.value.holder));
        // Counted in observed steps, not wall time, so a suspended machine never counts its sleep.
        let still = 0;
        let watched = 0;
        while (still < window && !last.value.released) {
          await sleep(step);
          const cur = await patiently("read the lease", () => store.current(last.epoch));
          const holder = (cur ?? last).value.holder;
          const nextBeat = await patiently("read the lease", () => store.beat(holder));
          watched += step;
          still = cur && cur.epoch === last.epoch && nextBeat === beat ? still + step : 0;
          if (cur) last = cur;
          beat = nextBeat;
          if (still === 0 && !last.value.released && watched >= window) {
            throw new LeaseRefusedError(
              `another app is active on this engine: ${describe(last)}. Two apps must not share an engine; stop that one first (docs/recovery.md).`,
            );
          }
        }
        // The lease may have moved to a different database meanwhile: judge it again.
        if (last.epoch !== seen.epoch || last.value.released) {
          known = last.epoch;
          continue;
        }
      }
      epoch = (seen?.epoch ?? 0) + 1;
      await patiently("start a heartbeat", async () => {
        mine = { ...mine, holder: randomUUID() };
        history.record(mine.holder);
        await store.startBeat(mine.holder);
      });
      // Before the create, so that no epoch ever exists beside a predecessor that can still renew.
      if (seen) await patiently("fence the previous app", () => store.fence(seen.value.holder));
      const firstTry = now();
      let lastTry = firstTry;
      const created = await patiently("take the lease", () => {
        lastTry = now();
        return store.create({ epoch, value: mine });
      });
      known = epoch; // created just now or before: it exists either way
      if (!created) {
        // Lost the race, or an earlier attempt's answer was lost and the lease is ours after all.
        const cur = await patiently("read the lease", () => store.current(known));
        if (cur?.epoch !== epoch || cur.value.holder !== mine.holder) {
          await store.fence(mine.holder).catch(() => {}); // only tidies up: this holder never got an epoch
          continue;
        }
      }
      // The lease counts from before the create. If the answer took so long (a suspended machine) that
      // another app may have taken it over since, judge it again as if it were somebody else's.
      confirmedAt = created ? lastTry : firstTry;
      if (now() - confirmedAt >= (ttlMs * 2) / 3) continue;
      waitOutHolder = window;
      break;
    }
  } catch (err) {
    if (err instanceof LeaseHttpError && err.status === 404) {
      log.warn("app lease: this engine has no cluster variables, so a second app on it cannot be detected (docs/recovery.md)");
      return NO_LEASE;
    }
    throw err;
  }

  let lost = false;
  let released = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const stopTimers = (): void => {
    clearTimeout(timer);
    clearTimeout(watchdog);
  };
  let renewing: Promise<void> = Promise.resolve();
  const lose = (reason: string): void => {
    if (lost || released) return;
    lost = true;
    stopTimers();
    opts.onLost(reason);
  };
  /** The lease ran out: another app may have replaced it. So this app never holds it again; it stops and starts
   *  over. */
  const lapse = (): void => {
    if (lost || released) return;
    lost = true;
    stopTimers();
    opts.onLapsed(`lease ${epoch} was not confirmed for ${Math.round((now() - confirmedAt) / 1000)}s`);
  };
  const lapsed = (): boolean => now() - confirmedAt >= ttlMs;
  /** Ends the lease at its deadline, whatever else is going on: a renewal can hang for longer than the lease
   *  lasts, and workers never ask {@link AppLease.active}. */
  const watch = (): void => {
    clearTimeout(watchdog);
    if (lost || released) return;
    watchdog = setTimeout(() => (lapsed() ? lapse() : watch()), Math.max(1, confirmedAt + ttlMs - now()));
    watchdog.unref?.();
  };
  const active = (): boolean => {
    if (lapsed()) lapse();
    return !lost && !released && now() - confirmedAt < (ttlMs * 2) / 3;
  };
  /** After a failed renewal the next try comes sooner: at the normal pace it would come too late. */
  let failing = false;
  let beats = 0;
  const renew = async (): Promise<void> => {
    if (lapsed()) return lapse();
    const startedAt = now();
    try {
      const kept = await store.renew(mine.holder, ++beats);
      if (!kept) lose("another app is taking over, and the engine refuses this one's renewals");
      // A write that landed only after the lease ran out proves nothing.
      else if (lapsed()) lapse();
      else {
        confirmedAt = startedAt;
        failing = false;
        watch();
      }
    } catch (err) {
      if (lapsed()) return lapse();
      failing = true;
      log.warn(`app lease: renewal failed (${message(err)}); ${active() ? "still active" : "polling is paused until it succeeds"}`);
    }
  };
  const schedule = (): void => {
    if (lost || released) return;
    timer = setTimeout(() => {
      renewing = renew().then(schedule);
    }, Math.floor(ttlMs / (failing ? 12 : 3)));
    timer.unref?.();
  };
  schedule();
  watch();
  if (waitOutHolder > 0) {
    log.info("app lease: the previous app stopped without releasing it; waiting until it must have noticed, in case it is only cut off");
    await sleep(waitOutHolder);
  }
  log.info(`app lease: this app is active (lease ${epoch})`);
  return {
    active,
    async release() {
      if (released) return;
      released = true;
      stopTimers();
      await renewing;
      if (lost) return;
      await store.release({ epoch, value: mine }).catch((err) => log.warn(`app lease: release failed (${message(err)})`));
    },
  };
}
