// Issue #1176 review — the 'awaiting' closer-look row is OWNED by the run that parked it. Every read
// checks the owner, and the row is retired on cancel and on resubmit, so a cancelled / replaced run's
// wait can never be mistaken for the current run's (which would release an ordinary review wait on
// a head change without a fresh review). One test per lifecycle edge.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootPreMigrated } from "#test-boot";
import { afterAssessmentRelease, endAssessmentWait, ownedAssessmentWait, readCloserLook, replayCloserLook, retireAssessmentWait, writeCloserLook } from "./closerLook.ts";
import { recordTerminationProvenance } from "./prTermination.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const KEY = "o/r#1";
const H = "68de21c0ffee";

async function withData(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-closer-"));
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const ts = new Date().toISOString();
    await app.db.table("pull_requests", "pr_key").insert({ pr_key: KEY, repo: "o/r", number: 1, url: "https://example.test/pr/1", status: "waiting_review", current_round: 0, process_key: "A", created_at: ts, updated_at: ts });
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

const parkedBy = (owner: string) => ({ phase: "awaiting" as const, head: H, jobKey: `job-${owner}`, result: '{"convergeBlocked":false,"assessmentPending":true}', owner });

test("#1176 owner: the owner round-trips through the DB and only its run reads it as an assessment wait", async () => {
  await withData(async (data) => {
    writeCloserLook(data, KEY, parkedBy("A"));
    const row = readCloserLook(data, KEY);
    assertEquals(row?.owner, "A");
    assert(ownedAssessmentWait(row, "A") !== null);
  });
});

test("#1176 owner: a stale row parked by another instance is not this run's wait", () => {
  assertEquals(ownedAssessmentWait(parkedBy("A"), "B"), null);
  // Fail closed: an ownerless (legacy) row, or an unknown current run, is never a wait either.
  assertEquals(ownedAssessmentWait({ phase: "awaiting", head: H }, "A"), null);
  assertEquals(ownedAssessmentWait(parkedBy("A"), null), null);
  // ...and is never replayed for another run's job.
  assertEquals(replayCloserLook(parkedBy("A"), "job-A", "B"), null);
  assert(replayCloserLook(parkedBy("A"), "job-A", "A") !== null);
});

test("#1176 owner: cancel retires the cancelled run's awaiting row, keeping the per-head record", async () => {
  await withData(async (data) => {
    writeCloserLook(data, KEY, parkedBy("A"));
    assert(await recordTerminationProvenance(data, KEY, "A", "operator cancel (test)"));
    const row = readCloserLook(data, KEY);
    assertEquals(row?.phase, "escalated");
    assertEquals(row?.head, H);
    assertEquals(row?.owner, undefined);
  });
});

test("#1176 owner: resubmit retires an earlier run's awaiting row but never the new run's own", async () => {
  await withData(async (data) => {
    writeCloserLook(data, KEY, parkedBy("A"));
    retireAssessmentWait(data, KEY, "B");
    assertEquals(readCloserLook(data, KEY)?.phase, "escalated");
    assertEquals(readCloserLook(data, KEY)?.head, H);
    writeCloserLook(data, KEY, parkedBy("B"));
    retireAssessmentWait(data, KEY, "B");
    assertEquals(readCloserLook(data, KEY)?.phase, "awaiting");
  });
});

test("#1176 poller release then parking-job redelivery still replays assessmentPending", () => {
  const parked = parkedBy("A");
  const released = afterAssessmentRelease(parked, "new head 99de21c");
  assert(released !== null && released.phase === "escalated");
  // The redelivered parking job neither demotes again nor loses its replay.
  assertEquals(endAssessmentWait(released, "job-A"), null);
  assertEquals(replayCloserLook(released, "job-A", "A")?.assessmentPending, true);
});
