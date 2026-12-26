// Simulate another handler's transaction on the shared SQLite connection (PR #2022 review).
import type { DataLayer } from "@nanobpm/urban";
import { serialTx } from "../app/serialTx.ts";

/** Resolves once another handler's `serialTx` transaction is OPEN; it rolls back `turns` event-loop turns later. Any
 *  write made meanwhile outside the write queue joins it and is lost. `done` settles after the rollback. */
export async function openRolledBackTx(data: DataLayer, turns = 5): Promise<{ done: Promise<void> }> {
  let done: Promise<void> = Promise.resolve();
  await new Promise<void>((opened) => {
    done = serialTx(data.open(), async () => {
      opened();
      for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
      throw new Error("rolled back");
    }).catch(() => {});
  });
  return { done };
}
