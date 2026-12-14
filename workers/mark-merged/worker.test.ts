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
    const h = makeHandler(async () => verdict);
    // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
    await assert.rejects(h({ variables: { prKey: "o/r#1137" } } as any, app as any), /refusing to mark o\/r#1137 merged/);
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
