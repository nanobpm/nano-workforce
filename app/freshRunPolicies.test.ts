// Issue #1259 review: every admission door resets per-run policy overrides for a FRESH run.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { bootPreMigrated } from "#test-boot";
import { setAutoAcceptPolicy } from "./autoAccept.ts";
import { readFollowUpPolicy, setFollowUpPolicy } from "./followUps.ts";
import { admitConvergenceTool } from "./mcpStart.ts";
import type { AppApi } from "@nanobpm/urban";
import startConvergenceLoop from "../operations/startConvergenceLoop.ts";
import { noopLog } from "../test/log.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");


test("#1259 the MCP convergence door clears a previous run's followUps + auto-accept overrides", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-fresh-policy-"));
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    setFollowUpPolicy(app.db, "o/r#5", "dispatch");
    setAutoAcceptPolicy(app.db, "o/r#5", 3);
    await admitConvergenceTool(app.db, app.engine, { pr: "o/r#5", agentSlaTimeout: "PT1H" });
    assert.equal(readFollowUpPolicy(app.db, ["o/r#5"]), null);
    assert.equal(app.db.source().db.all("SELECT 1 FROM auto_accept_policies WHERE subject_key = 'o/r#5'").length, 0);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#1264 review: a failed convergence admission does not leave its followUps override behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-fresh-policy-"));
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    setFollowUpPolicy(app.db, "o/r#6", "off");
    const engine = new Proxy(app.engine, {
      get: (t, p) => (p === "createInstance" ? () => Promise.reject(new Error("engine down")) : Reflect.get(t, p)),
    });
    const api = { data: app.db, engine, log: noopLog() } as unknown as AppApi;
    const input = { req: {} as Request, params: {}, query: {}, body: { pr: "o/r#6", followUps: "dispatch", agentSlaTimeout: "PT1H" } };
    await assert.rejects(Promise.resolve().then(() => startConvergenceLoop(input as never, api)));
    assert.equal(readFollowUpPolicy(app.db, ["o/r#6"]), "off");
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
