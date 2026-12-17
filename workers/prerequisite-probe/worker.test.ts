// Issue #1384: the detect/probe workers record, settle and project the parked-prerequisite edge.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootTestApp } from "@nanobpm/urban-testkit";
import { readParkedPrerequisites } from "../../app/featurePrerequisite.ts";
import { makeHandler as makeDetect } from "../detect-prerequisite/worker.ts";
import { makeHandler as makeProbe } from "./worker.ts";

const APP_ROOT = resolve(import.meta.dirname, "..", "..");
const log = { info: () => {}, warn: () => {}, error: () => {} };

async function withApp(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-prereq-"));
  const app = await bootTestApp(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

const job = (variables: Record<string, unknown>) => ({ jobKey: "J", processInstanceKey: "PI-1", variables }) as never;

test("detect records the parked edge, /status projects it, and a merged parent settles it with a resume nudge", async () => {
  await withApp(async (data) => {
    const app = { data, log } as never;
    const detect = makeDetect(async () => ({ merged: false, state: "open" }));
    const out = await detect(job({ status: "waiting", blockedOnPr: "o/r#7", subjectKey: "o/r#100" }), app);
    assertEquals(out, { prerequisitePr: "o/r#7" });
    assertEquals(readParkedPrerequisites(data).map((p) => [p.subjectKey, p.waitsOnPr, p.processInstanceKey]), [["o/r#100", "o/r#7", "PI-1"]]);

    let state = { merged: false, state: "open" };
    const probe = makeProbe(async () => state);
    assertEquals(await probe(job({ prerequisitePr: "o/r#7", subjectKey: "o/r#100" }), app), { prerequisiteState: "open" });
    assertEquals(readParkedPrerequisites(data).length, 1, "still parked while open");
    state = { merged: true, state: "closed" };
    const merged = await probe(job({ prerequisitePr: "o/r#7", subjectKey: "o/r#100" }), app);
    assertEquals(merged.prerequisiteState, "merged");
    assert(String(merged.retryNudge).includes("MERGED"));
    assertEquals(readParkedPrerequisites(data).length, 0, "settled edges leave the queue");
  });
});

test("a closed parent escalates with a question; the last attempt on an open parent times out", async () => {
  await withApp(async (data) => {
    const app = { data, log } as never;
    const closed = await makeProbe(async () => ({ merged: false, state: "closed" }))(job({ prerequisitePr: "o/r#7", subjectKey: "s" }), app);
    assertEquals([closed.prerequisiteState, closed.status], ["closed", "escalated"]);
    assert(String(closed.question).includes("CLOSED"));
    const late = await makeProbe(async () => ({ merged: false, state: "open" }))(job({ prerequisitePr: "o/r#7", subjectKey: "s", lastAttempt: true }), app);
    assertEquals([late.prerequisiteState, late.status], ["timed_out", "escalated"]);
  });
});

test("a PR inferred from escalation text must be readable on GitHub to park", async () => {
  await withApp(async (data) => {
    const app = { data, log } as never;
    const v = { status: "escalated", question: "Needs the unmerged PR o/r#7. Wait or stack?", subjectKey: "s" };
    assertEquals(await makeDetect(async () => null)(job(v), app), { prerequisitePr: null });
    assertEquals(readParkedPrerequisites(data).length, 0);
    assertEquals(await makeDetect(async () => ({ merged: false, state: "open" }))(job(v), app), { prerequisitePr: "o/r#7" });
  });
});
