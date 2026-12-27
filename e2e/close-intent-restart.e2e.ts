// Restart e2e for the close+reopen nudge's close-intent protocol (issue #1857, the real-app-boot half of
// its done-when; the transition-by-transition unit coverage is app/closeIntentCrashRecovery.test.ts).
//
// Each scenario runs the REAL app three times over ONE on-disk SQLite database:
//   1. a boot that seeds the tracked PR, then stops cleanly;
//   2. a child process that boots the app and runs the production nudge pass on the `gh` transport, and is
//      SIGKILLed while one configured `gh` call hangs — a real crash at one protocol transition (the close
//      not sent / sent but unconfirmed / confirmed but not reopened / reopened but not settled);
//   3. a fresh boot over the same file that runs recovery passes.
// `gh` is a fake (e2e/support/fake-gh.ts) holding the PR's state, its issue events and every mutation, and
// it replays DELAYED and STALE reads: a scan taken before a mutation applied, and a lagging fresh re-read.
// After recovery each scenario asserts the invariants of app/closeIntentCrashRecovery.test.ts: the PR nwf
// closed ends OPEN, or, when nwf cannot prove the close was its own, keeps its intent so the merge path
// escalates (never read as terminal); the PR is closed at most once for the head and the head is recorded
// once; the intent is settled once the nudge is proven to have run.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { CLOSE_REQUEST_LEASE_MS, closedPrIsGone, readCloseIntent } from "../app/closeIntent.ts";
import { prs } from "../app/prSubmit.ts";
import { APP_ROOT, HEAD, installFakeGh, KEY, nudgePass, OWNER, seedPr } from "./support/close-intent-restart.ts";
import { type FakeGhState, readFakeGhState, writeFakeGhState } from "./support/fake-gh.ts";

const CHILD = join(APP_ROOT, "e2e/support/close-intent-crash-child.ts");
const HANG_WAIT_MS = 90_000;

describe("close-intent recovery across a real app restart (issue #1857)", () => {
  let dir: string;
  let dbUrl: string;
  let statePath: string;
  let ghEnv: Record<string, string>;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    dir = testTmpDir("nwf-close-intent-restart-");
    dbUrl = `file:${join(dir, "app.db")}`;
    ({ statePath, env: ghEnv } = installFakeGh(dir));
    for (const [k, v] of Object.entries(ghEnv)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    const seed = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: dbUrl } });
    await seedPr(seed.db);
    await seed.stop();
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const gh = (): FakeGhState => readFakeGhState(statePath);
  const setGh = (patch: Partial<FakeGhState>): void => writeFakeGhState(statePath, { ...gh(), ...patch });

  /** Boots the app in a child process and SIGKILLs it while the `gh` call matching `match` hangs. */
  async function crashAt(match: string, apply: boolean): Promise<void> {
    setGh({ hang: { match, apply } });
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", CHILD], {
      cwd: APP_ROOT,
      env: { ...process.env, ...ghEnv, NANO_APP_DB_URL: dbUrl },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (b) => (output += String(b)));
    child.stderr.on("data", (b) => (output += String(b)));
    const exited = new Promise<void>((r) => child.once("exit", () => r()));
    const deadline = Date.now() + HANG_WAIT_MS;
    let hungPid: number | null = null;
    while (hungPid === null) {
      if (child.exitCode !== null) assert.fail(`the app exited before the "${match}" hang fired:\n${output}`);
      if (Date.now() > deadline) {
        child.kill("SIGKILL");
        assert.fail(`the "${match}" hang never fired:\n${output}`);
      }
      await new Promise((r) => setTimeout(r, 50));
      hungPid = gh().hungPid;
    }
    child.kill("SIGKILL");
    await exited;
    try {
      process.kill(hungPid, "SIGKILL");
    } catch {
      // already gone with its parent
    }
    setGh({ hungPid: null });
  }

  /** Boots the app again over the same on-disk database. */
  async function restart() {
    return await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: dbUrl } });
  }

  const head = async (app: Awaited<ReturnType<typeof restart>>) => (await prs(app.db).get(KEY))?.fresh_head_run_head ?? null;

  test("crash after requestClose (close never sent): kept inside the lease, dropped past it, then nudged exactly once", async () => {
    await crashAt("pr close", false);
    assert.deepEqual([gh().state, gh().closes], ["OPEN", 0]);
    const app = await restart();
    try {
      assert.equal((await readCloseIntent(app.db, KEY))?.state, "close-requested");
      // A DELAYED OPEN read inside the lease: the close may still be in flight, so nothing settles or re-nudges.
      assert.equal(await nudgePass(app.db, "open"), false);
      assert.deepEqual([gh().closes, (await readCloseIntent(app.db, KEY))?.state], [0, "close-requested"]);
      // Past the lease an OPEN PR proves the close never landed: the request is dropped...
      const aged = new Date(Date.now() - CLOSE_REQUEST_LEASE_MS - 1_000).toISOString();
      await app.db.open().exec("UPDATE pr_close_intents SET requested_at = ? WHERE pr_key = ?", [aged, KEY]);
      assert.equal(await nudgePass(app.db, "open"), false);
      assert.deepEqual([gh().closes, await readCloseIntent(app.db, KEY), await head(app)], [0, null, null]);
      // ...and the next pass retries the nudge, which completes once.
      assert.equal(await nudgePass(app.db, "open"), true);
      assert.deepEqual([gh().state, gh().closes, gh().reopens, await head(app), await readCloseIntent(app.db, KEY)], ["OPEN", 1, 1, HEAD, null]);
      assert.deepEqual(gh().escapes, []);
    } finally {
      await app.stop();
    }
  });

  test("crash after gh pr close lands, before confirmClosed: never reopened unproven, never terminal, kept for escalation", async () => {
    await crashAt("pr close", true);
    assert.deepEqual([gh().state, gh().closes], ["CLOSED", 1]);
    const app = await restart();
    try {
      assert.equal((await readCloseIntent(app.db, KEY))?.state, "close-requested");
      // An unconfirmed request on a CLOSED PR is an unknown close (it could be a person's): kept, not reopened.
      assert.equal(await nudgePass(app.db, "closed"), false);
      assert.deepEqual([gh().state, gh().reopens, (await readCloseIntent(app.db, KEY))?.state], ["CLOSED", 0, "close-requested"]);
      assert.equal(await closedPrIsGone(app.db, KEY, async () => gh().state === "CLOSED", OWNER), false);
      assert.deepEqual(gh().escapes, []);
    } finally {
      await app.stop();
    }
  });

  test("crash after confirmClosed, before the reopen: the restarted app reopens on nwf's close evidence, and a stale CLOSED scan changes nothing", async () => {
    await crashAt("pr reopen", false);
    assert.deepEqual([gh().state, gh().closes, gh().reopens], ["CLOSED", 1, 0]);
    const app = await restart();
    try {
      const intent = await readCloseIntent(app.db, KEY);
      assert.equal(intent?.state, "closed-observed");
      assert.equal(intent?.closed_event_id, gh().events.find((e) => e.event === "closed")?.id);
      assert.equal(await nudgePass(app.db, "closed"), true);
      assert.deepEqual([gh().state, gh().closes, gh().reopens, await head(app), await readCloseIntent(app.db, KEY)], ["OPEN", 1, 1, HEAD, null]);
      // A STALE CLOSED scan (taken before the reopen applied) re-nudges nothing and reopens nothing.
      assert.equal(await nudgePass(app.db, "closed"), false);
      assert.deepEqual([gh().closes, gh().reopens], [1, 1]);
      assert.deepEqual(gh().escapes, []);
    } finally {
      await app.stop();
    }
  });

  test("crash after the reopen, before settling: a lagging fresh read keeps the evidence, then the nudge settles once", async () => {
    await crashAt("pr reopen", true);
    assert.deepEqual([gh().state, gh().closes, gh().reopens], ["OPEN", 1, 1]);
    const app = await restart();
    try {
      assert.equal((await readCloseIntent(app.db, KEY))?.state, "closed-observed");
      // The scan says OPEN but the fresh confirming `gh pr view` is a lagging replica still reporting CLOSED.
      setGh({ staleViews: ["CLOSED"] });
      assert.equal(await nudgePass(app.db, "open"), false);
      assert.deepEqual([(await readCloseIntent(app.db, KEY))?.state, await head(app)], ["closed-observed", null]);
      // Once reads agree the nudge is settled exactly once, without closing the PR again.
      assert.equal(await nudgePass(app.db, "open"), false);
      assert.deepEqual([await readCloseIntent(app.db, KEY), await head(app), gh().closes, gh().reopens], [null, HEAD, 1, 1]);
      assert.deepEqual(gh().escapes, []);
    } finally {
      await app.stop();
    }
  });
});
