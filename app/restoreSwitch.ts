// nano-workforce — restore-pending: the one durable switch after a restore (issue #2041).
//
// A restored database carries a row in `app_restores` without `ended_at`. While there is one, the app hosts no
// worker and runs no poller (main.ts), and the two places every action goes through refuse:
//   - {@link gateStarts}: the engine client's `createInstance`, which every start of a run uses;
//   - {@link assertRestoreEnded}: `withPrWrite` (app/github.ts), which every write to a PR uses, a merge above all.
// Only the operator ends it, with `endRestorePending` (operations/endRestorePending.ts).
//
// A PR whose run was lost stays in `restore_lost_prs`, also after the switch is cleared: what it depended on may
// be lost too. Only a start inside {@link asSubmission}, the explicit submission of that PR, is let through.
//
// The state is read from the database at each request, never cached, so it holds across restarts.
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { EngineClient } from "@nanobpm/urban";

/** Refused because of a restore. Status 403: a definite refusal, nothing was created (app/engineCreate.ts). */
export class RestoreRefusedError extends Error {
  readonly status = 403;
}

function readDb<T>(path: string, table: string, read: (db: DatabaseSync) => T, none: T): T {
  if (path === ":memory:" || !existsSync(path)) return none;
  const db = new DatabaseSync(path, { timeout: 30_000 });
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) === undefined ? none : read(db);
  } finally {
    db.close();
  }
}

/** Whether the database at `path` was restored and the operator has not ended the recovery yet. */
export const restorePending = (path: string): boolean =>
  readDb(path, "app_restores", (db) => db.prepare("SELECT 1 FROM app_restores WHERE ended_at IS NULL").get() !== undefined, false);

const isLost = (path: string, prKey: string): boolean =>
  readDb(path, "restore_lost_prs", (db) => db.prepare("SELECT 1 FROM restore_lost_prs WHERE pr_key = ?").get(prKey) !== undefined, false);

const submission = new AsyncLocalStorage<string>();
/** Run the explicit submission of `prKey`: the only thing that starts a PR lost in a restore again. */
export const asSubmission = <T>(prKey: string, fn: () => Promise<T>): Promise<T> => submission.run(prKey.toLowerCase(), fn);

let guarded: string | undefined;
/** The database whose switch {@link assertRestoreEnded} reads. `main.ts` sets it once. */
export function guardPrWrites(path: string | undefined): void {
  guarded = path;
}

/** The one check in front of every write to a PR. */
export function assertRestoreEnded(): void {
  if (guarded !== undefined && restorePending(guarded)) throw new RestoreRefusedError("the app was restored from a backup and changes no PR until an operator ends the recovery (docs/recovery.md)");
}

/** The engine client with the one check in front of every start. */
export function gateStarts(engine: EngineClient, path: string): EngineClient {
  const createInstance: EngineClient["createInstance"] = async (input) => {
    if (restorePending(path)) throw new RestoreRefusedError("the app was restored from a backup and starts nothing until an operator ends the recovery (docs/recovery.md)");
    const prKey = input.variables?.prKey;
    const lost = typeof prKey === "string" && isLost(path, prKey);
    if (lost && submission.getStore() !== prKey.toLowerCase()) throw new RestoreRefusedError(`the run of ${prKey} was lost in a restore: check the PR and submit it again (docs/recovery.md)`);
    const created = await engine.createInstance(input);
    if (lost) readDb(path, "restore_lost_prs", (db) => db.prepare("DELETE FROM restore_lost_prs WHERE pr_key = ?").run(prKey), undefined);
    return created;
  };
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === "createInstance") return createInstance;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
