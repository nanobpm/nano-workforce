// Atomicity of the merge-audit wait close and the merge-answer reconcile (issue #1129 review), exercised
// against the REAL provisioned SQLite data layer so the compare-and-set and the transaction rollback are
// validated, not modelled by a table double.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { DataLayer, GatewayDataSource } from "@nanobpm/urban";
import { bootTestApp } from "@nanobpm/urban-testkit";
import handler from "../workers/answer-escalation/worker.ts";
import { reviewWaitReason } from "./reviewWait.ts";
import { endOpenMergeAuditWait } from "./reviewWaitAudit.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const PR = "o/r#1";

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-rwa-"));
  const app = await bootTestApp(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const ts = new Date().toISOString();
    await app.db.table("pull_requests", "pr_key").insert({
      pr_key: PR, repo: "o/r", number: 1, url: "https://github.com/o/r/pull/1", status: "escalated", current_round: 0, process_key: "pi-1", created_at: ts, updated_at: ts,
    });
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

const mergeRows = async (data: DataLayer) =>
  (await data.table("merges", "id").find({ pr_key: PR })).map((r) => ({ id: Number(r.id), outcome: String(r.outcome), detail: String(r.detail ?? "") }));
const addWait = (data: DataLayer, outcome: string) =>
  data.table("merges", "id").insert({ pr_key: PR, outcome, method: "test", detail: "[head 51c424c0000000]", at: new Date().toISOString() });

/** `data` with `open()` replaced (a Proxy: the data layer is a class, so a spread drops its methods). */
function withOpen(data: DataLayer, open: (name?: string) => GatewayDataSource): DataLayer {
  return new Proxy(data, { get: (t, k) => (k === "open" ? open : Reflect.get(t, k, t)) });
}

/** A data layer whose `open()` source runs `hook` once, between the close's read and its write. */
function interleaved(data: DataLayer, hook: () => Promise<void>): DataLayer {
  let fired = false;
  const wrap = (src: GatewayDataSource): GatewayDataSource => ({
    query: async (sql, params) => {
      const rows = await src.query(sql, params);
      if (!fired && /FROM "merges"/.test(sql)) {
        fired = true;
        await hook();
      }
      return rows as never;
    },
    exec: (sql, params) => src.exec(sql, params),
    tx: (f) => src.tx((t) => f(wrap(t))),
    table: (n, k) => src.table(n, k),
    schema: () => src.schema(),
  });
  return withOpen(data, (name) => wrap(data.open(name)));
}

test("endOpenMergeAuditWait: a NEWER wait opened between the read and the write is never hidden (CAS)", async () => {
  await withData(async (data) => {
    await addWait(data, "review-requested");
    const racing = interleaved(data, async () => {
      await addWait(data, "human-assessment");
    });
    const wrote = await endOpenMergeAuditWait(racing, PR, "arm-merge", "re-armed");
    assertEquals(wrote, false, "the stale close loses the compare-and-set");
    assertEquals(reviewWaitReason(await mergeRows(data)), "waiting_human_assessment(51c424c)", "the newer wait stays visible");
  });
});

test("endOpenMergeAuditWait: closes the wait when nothing raced", async () => {
  await withData(async (data) => {
    await addWait(data, "review-requested");
    assertEquals(await endOpenMergeAuditWait(data, PR, "arm-merge", "re-armed"), true);
    assertEquals(reviewWaitReason(await mergeRows(data)), null);
  });
});

test("answer-escalation: a failure mid-write rolls back the WHOLE merge-answer reconcile (no partial write)", async () => {
  await withData(async (data) => {
    await addWait(data, "human-assessment");
    const esc = await data.table("escalations", "id").insert({ pr_key: PR, round_no: 1, kind: "question", question: "CI hung", status: "open", asked_at: new Date().toISOString() });
    const escId = Number(esc);
    // Fail the audit close (the LAST write of the unit) once.
    let armed = true;
    const failing = withOpen(data, (name?: string) => {
        const src = data.open(name);
        const wrap = (s: GatewayDataSource): GatewayDataSource => ({
          query: (q, p) => s.query(q, p),
          exec: async (q, p) => {
            if (armed && /INSERT INTO "merges"/.test(q)) {
              armed = false;
              throw new Error("audit insert failed");
            }
            return s.exec(q, p);
          },
          tx: (f) => s.tx((t) => f(wrap(t))),
          table: (n, k) => s.table(n, k),
          schema: () => s.schema(),
        });
        return wrap(src);
      });
    const job = { processInstanceKey: "pi-1", variables: { prKey: PR, answer: "fix: x", answerContext: "merge", escalationId: escId } };
    let threw = false;
    try {
      await handler(job as never, { data: failing } as never);
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
    const escRow = (await data.table("escalations", "id").find({ id: escId }))[0];
    assertEquals(escRow.status, "open", "the escalation retirement rolled back with the failed close");
    assertEquals((await data.table("pull_requests", "pr_key").find({ pr_key: PR }))[0].status, "escalated", "the PR status rolled back too");
    assertEquals(reviewWaitReason(await mergeRows(data)), "waiting_human_assessment(51c424c)");
    // The redelivery redoes the whole unit.
    await handler(job as never, { data: failing } as never);
    assertEquals((await data.table("escalations", "id").find({ id: escId }))[0].status, "answered");
    assertEquals((await data.table("pull_requests", "pr_key").find({ pr_key: PR }))[0].status, "merging");
    assertEquals(reviewWaitReason(await mergeRows(data)), null);
  });
});
