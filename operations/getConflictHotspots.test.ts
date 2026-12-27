// getConflictHotspots must queue its ranking read behind the shared transaction chain (PR 1506 review):
// a read issued while a serialTx is open would see half-inserted / later-rolled-back conflict rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { serialTx } from "../app/serialTx.ts";
import { noopLog } from "../test/log.ts";
import handler from "./getConflictHotspots.ts";

// biome-ignore lint/suspicious/noExplicitAny: test-only op handler signature.
type Handler = (ctx: any, app: AppApi) => Promise<any>;

test("getConflictHotspots: the ranking read waits for an open serialTx to commit", async () => {
  let reads = 0;
  const data = new Proxy(
    {},
    {
      get() {
        reads++;
        throw new Error("read");
      },
    },
  );
  const app = { data, log: noopLog() } as unknown as AppApi;
  let release: () => void = () => {};
  const held = serialTx({ tx: (fn: (t: null) => Promise<void>) => fn(null) }, () => new Promise<void>((r) => (release = r)));
  const pending = (handler as Handler)({ req: { headers: new Headers() }, params: {}, query: {} }, app).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reads, 0, "ranking read ran while a transaction was still open");
  release();
  await held;
  await pending;
  assert.ok(reads > 0, "ranking read ran after the transaction committed");
});
