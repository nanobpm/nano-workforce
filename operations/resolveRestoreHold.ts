// POST /app/api/actions/restore/hold → operationId `resolveRestoreHold` (issue #2041):
// `nwf holds resolve <processInstanceKey> resume|cancel` — the only way out of the held state a restore puts
// every live run in (app/restoreHolds.ts).
//
//   resume: the operator has checked the reason; the run takes its lock and goes on.
//   cancel: the run is terminated through the ONE cancel implementation (`cancelTrackedRun`). A run the app has
//           no row for goes straight to the engine; one whose instance had already ended only gets its end recorded.
//
// Operator-only: excluded from the MCP surface.

import type { AppApi } from "@nanobpm/urban";
import { cancelInstanceReconciling } from "@nanobpm/urban";
import type { Caller } from "@nanobpm/urban/runtime";
import { declaredAgentOf } from "../app/declaredAgent.ts";
import { repoAccess, requireOperator } from "../app/identity.ts";
import { engineBackedBindings, resolveTrackedInstance } from "../app/instanceTracking.ts";
import { releaseRepoLocksConfirmed } from "../app/repoLockStore.ts";
import { tableOf } from "../app/restoreCatchUp.ts";
import { closeCancelledHold, engineSuspension, openHold, type RestoreHold, resumeHeld, withHold } from "../app/restoreHolds.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";
import { cancelTrackedRun, runRepos } from "./cancelInstance.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";
const NOT_HELD = "no held run with this process instance key";

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The repositories a held run works on. A run without a row is known by the process its hold names: a delivery
 *  graph spans several repositories, and only the check for graphs finds them all. */
export async function heldRunRepos(app: AppApi, hold: Pick<RestoreHold, "root_key" | "process_id">): Promise<string[] | undefined> {
  const table = tableOf(hold.process_id);
  return await runRepos(app, hold.root_key, (await resolveTrackedInstance(app.data, hold.root_key)) ?? (table === undefined ? null : { table, row: {} }));
}

/** Why a verified user may not decide about this run: they need write access to every repo it works on. */
async function denied(app: AppApi, hold: RestoreHold, caller: Caller | undefined) {
  if (caller?.kind !== "user") return null;
  const repos = await heldRunRepos(app, hold);
  if (repos === undefined) return { status: 403 as const, body: { error: "Insufficient permissions: could not establish the run's repository to verify write access" } };
  for (const repo of repos) {
    const access = await repoAccess.check(caller, repo);
    if (!access.ok) return { status: access.status, body: access.body };
  }
  return null;
}

/** End the run on the engine and in its record. An error leaves the hold open, so it can be tried again. */
async function cancelHeld(app: AppApi, hold: RestoreHold, input: { by: string; reason: string }, caller: Caller | undefined, agent: string | null): Promise<string | null> {
  const key = hold.root_key;
  // The engine's answer to a command, not a search, tells whether it still has the run. One that it has not (it
  // ended long ago, or the engine was reset) cannot be cancelled there; without this its hold could never end.
  const live = await engineSuspension(key, "suspension");
  // The row a hold names can belong to another run by now: a PR's row goes from its convergence loop to its merge loop.
  const tracked = hold.table_name !== "" && (await resolveTrackedInstance(app.data, key)) !== undefined;
  if (live) {
    if (tracked) {
      const res = await cancelTrackedRun(app, { processInstanceKey: key, actor: input.by, reason: input.reason }, "/actions/restore/hold", caller, agent);
      if (res.status !== 200) return "error" in res.body && res.body.error ? res.body.error : `the cancel answered ${res.status}`;
    } else {
      const res = await cancelInstanceReconciling(app, [...engineBackedBindings()], key);
      if (!res.ok) return res.error ?? "the engine did not end the run";
    }
  }
  if (!live || !tracked) {
    const lock = await releaseRepoLocksConfirmed(app.data, app.engine, key);
    if (!lock.confirmed) return `the run's repo lock could not be released: ${lock.error ?? "unknown"}`;
  }
  await closeCancelledHold(app.data, hold, input.by);
  return null;
}

export default defineOperation("resolveRestoreHold", async ({ req, body, caller }, app) => {
  const operator = requireOperator(caller);
  if (!operator.ok) return { status: operator.status, body: operator.body };
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("resolveRestoreHold rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const src: unknown = body;
  const field = (k: string): unknown => (typeof src === "object" && src !== null ? Reflect.get(src, k) : undefined);
  const key = str(field("processInstanceKey"));
  const action = field("action");
  if (!key || (action !== "resume" && action !== "cancel")) return { status: 400, body: { error: "processInstanceKey and an action (resume or cancel) are required" } };
  if (!app.data) return { status: 503, body: { error: "no data layer" } };
  const by = str(field("actor")) || "operator";
  const reason = str(field("reason")) || "held after a restore";

  return await withHold(key, async () => {
    const hold = await openHold(app.data, key);
    if (hold === undefined) return { status: 404, body: { error: NOT_HELD } };
    const no = await denied(app, hold, caller);
    if (no) return no;
    if (action === "resume") {
      const res = await resumeHeld(app.data, app.engine, { rootKey: key, exclusive: field("exclusive") === true, by });
      if (!res.ok) return { status: res.status, body: { error: res.error } };
    } else {
      const error = await cancelHeld(app, hold, { by, reason }, caller, declaredAgentOf(req, app.log));
      if (error !== null) return { status: 502, body: { error } };
    }
    const resolution = action === "resume" ? ("resumed" as const) : ("cancelled" as const);
    app.log.info(`audit: held run ${key} (${hold.row_key ?? hold.process_id}) ${resolution} actor=${by} reason=${reason}`);
    return { status: 200, body: { processInstanceKey: key, resolution, actor: by } };
  });
});
