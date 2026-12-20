// Issue #1221: pr.mark-merged is the one convergence point of every landing path, so it refuses to
// record a terminal `merged` for a PR GitHub definitely reports as not merged.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { makeHandler } from "./worker.ts";

function fakeApp() {
  const updates: unknown[] = [];
  const app = {
    data: {
      table: (name: string) => ({
        update: async (_k: string, v: unknown) => void updates.push(v),
        findOne: async () => null,
        insert: async (row: unknown) => void updates.push({ table: name, row }),
      }),
      query: async () => [],
    },
    engine: {},
    log: { info() {}, warn() {}, error() {} },
  };
  return { app, updates };
}

test("#1221/#1222 mark-merged throws (incident) and writes nothing unless GitHub explicitly confirms", async () => {
  for (const verdict of [false, null]) {
    const { app, updates } = fakeApp();
    const h = makeHandler(async () => verdict, { sleep: async () => {} });
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
    await assert.rejects(h({ variables: { prKey: "o/r#1137" } } as any, app as any), verdict === null ? /could not read o\/r#1137/ : /refusing to mark o\/r#1137 merged/);
    assert.deepEqual(updates, []);
  }
});

test("#1221 mark-merged records merged when GitHub confirms", async () => {
  for (const verdict of [true]) {
    const { app, updates } = fakeApp();
    const h = makeHandler(async () => verdict);
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
    await h({ variables: { prKey: "o/r#1137" } } as any, app as any).catch(() => undefined);
    // The GitHub confirmation is persisted durably first (fences a stale OPEN repair, #1222)…
    assert.equal((updates[0] as { table?: string } | undefined)?.table, "pr_merge_verifications");
    assert.equal((updates[1] as { status?: string } | undefined)?.status, "merged");
  }
});

function seq(values: (boolean | null)[]) {
  let i = 0;
  const calls = { n: 0 };
  return {
    calls,
    confirm: async () => {
      calls.n++;
      return values[Math.min(i++, values.length - 1)] ?? null;
    },
  };
}

test("#1713 a null (unreadable) read is retried with backoff and records merged once GitHub confirms", async () => {
  const { app, updates } = fakeApp();
  const { confirm, calls } = seq([null, null, true]);
  const sleeps: number[] = [];
  const h = makeHandler(confirm, { sleep: async (ms) => void sleeps.push(ms), nullBaseDelayMs: 100 });
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
  await h({ variables: { prKey: "o/r#1" } } as any, app as any).catch(() => undefined);
  assert.equal(calls.n, 3);
  assert.deepEqual(sleeps, [100, 200]);
  assert.equal((updates[1] as { status?: string } | undefined)?.status, "merged");
});

test("#1713 a persistently null read fails the job as unreadable (retryable), not as 'not merged'", async () => {
  const { app, updates } = fakeApp();
  const { confirm, calls } = seq([null]);
  const h = makeHandler(confirm, { sleep: async () => {} });
  await assert.rejects(
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
    h({ variables: { prKey: "o/r#1" } } as any, app as any),
    (e: Error) => e.name === "MergeStateUnreadableError" && !/refusing/.test(e.message),
  );
  assert.equal(calls.n, 3);
  assert.deepEqual(updates, []);
});

test("#1713 a definite false is re-read once after a delay (read-after-merge lag) and then accepted if merged", async () => {
  const { app, updates } = fakeApp();
  const { confirm, calls } = seq([false, true]);
  const sleeps: number[] = [];
  const h = makeHandler(confirm, { sleep: async (ms) => void sleeps.push(ms), notMergedRecheckDelayMs: 50 });
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
  await h({ variables: { prKey: "o/r#1" } } as any, app as any).catch(() => undefined);
  assert.equal(calls.n, 2);
  assert.deepEqual(sleeps, [50]);
  assert.equal((updates[1] as { status?: string } | undefined)?.status, "merged");
});

test("#1713 a false confirmed by the re-read raises the not-merged incident after exactly two reads", async () => {
  const { app, updates } = fakeApp();
  const { confirm, calls } = seq([false, false]);
  const h = makeHandler(confirm, { sleep: async () => {} });
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
  await assert.rejects(h({ variables: { prKey: "o/r#1" } } as any, app as any), /refusing to mark o\/r#1 merged/);
  assert.equal(calls.n, 2);
  assert.deepEqual(updates, []);
});
