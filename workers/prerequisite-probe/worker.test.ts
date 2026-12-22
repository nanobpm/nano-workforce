// Issue #1384: the probe worker records, settles and projects the parked-prerequisite edge.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { readParkedPrerequisites, recordPrerequisite, settlePrerequisite } from "../../app/featurePrerequisite.ts";
import { makeHandler as makeDetect } from "../detect-prerequisite/worker.ts";
import { makeHandler as makeProbe } from "./worker.ts";

const APP_ROOT = resolve(import.meta.dirname, "..", "..");
const log = { info: () => {}, warn: () => {}, error: () => {} };

async function withApp(fn: (data: DataLayer) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-prereq-");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await fn(app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

const job = (variables: Record<string, unknown>, pi = "PI-1") => ({ jobKey: "J", processInstanceKey: pi, variables }) as never;

/** Project an implement-cell instance's lifecycle the way urban's instance tracker does. */
function instanceState(data: DataLayer, pi: string, state: string): void {
  data.source().db.run(
    "INSERT INTO _urban_instance_state (process_instance_key, state, waiting_on_human, updated_at) VALUES (?, ?, 0, 't') ON CONFLICT (process_instance_key) DO UPDATE SET state = excluded.state",
    [pi, state],
  );
}

test("the wait's probe records the parked edge (keyed on the wait instance), /status projects it, and a merged parent settles it", async () => {
  await withApp(async (data) => {
    const app = { data, log } as never;
    instanceState(data, "PI-1", "ACTIVE");
    const detect = makeDetect(async () => ({ merged: false, state: "open" }));
    const out = await detect(job({ status: "waiting", blockedOnPr: "o/r#7", subjectKey: "o/r#100" }, "PI-cell"), app);
    assertEquals(out, { prerequisitePr: "o/r#7" });
    assertEquals(readParkedPrerequisites(data).length, 0, "detect only routes; the wait instance owns the edge");

    let state = { merged: false, state: "open" };
    const probe = makeProbe(async () => state);
    assertEquals(await probe(job({ prerequisitePr: "o/r#7", subjectKey: "o/r#100" }), app), { prerequisiteState: "open", wakeKey: "dependency:o/r#7" });
    assertEquals(readParkedPrerequisites(data).map((p) => [p.subjectKey, p.waitsOnPr, p.processInstanceKey]), [["o/r#100", "o/r#7", "PI-1"]]);
    assertEquals(await probe(job({ prerequisitePr: "o/r#7", subjectKey: "o/r#100" }), app), { prerequisiteState: "open", wakeKey: "dependency:o/r#7" });
    assertEquals(readParkedPrerequisites(data).length, 1, "re-probing is idempotent");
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
    const late = await makeProbe(async () => ({ merged: false, state: "open" }))(job({ prerequisitePr: "o/r#7", subjectKey: "s", lastAttempt: true }, "PI-2"), app);
    assertEquals([late.prerequisiteState, late.status], ["timed_out", "escalated"]);
  });
});

test("only the last-attempt probe forces a fresh (uncached) parent read, so a stale open snapshot cannot time out a merged parent", async () => {
  await withApp(async (data) => {
    const app = { data, log } as never;
    const seen: boolean[] = [];
    // A reader that, like the gh snapshot cache, returns a stale `open` unless asked for a fresh read.
    const probe = makeProbe(async (_r, _n, fresh) => {
      seen.push(fresh);
      return fresh ? { merged: true, state: "merged" } : { merged: false, state: "open" };
    });
    const early = await probe(job({ prerequisitePr: "o/r#7", subjectKey: "s" }), app);
    assertEquals(early.prerequisiteState, "open");
    const last = await probe(job({ prerequisitePr: "o/r#7", subjectKey: "s", lastAttempt: true }), app);
    assertEquals(last.prerequisiteState, "merged");
    assertEquals(seen, [false, true]);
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

test("two cells of one plan waiting on the same parent keep separate edges; settling one leaves the other", async () => {
  await withApp(async (data) => {
    const app = { data, log } as never;
    instanceState(data, "PI-A", "ACTIVE");
    instanceState(data, "PI-B", "ACTIVE");
    const open = makeProbe(async () => ({ merged: false, state: "open" }));
    const v = { prerequisitePr: "o/r#7", subjectKey: "plan-1" };
    await open(job(v, "PI-A"), app);
    await open(job(v, "PI-B"), app);
    assertEquals(readParkedPrerequisites(data).map((p) => p.processInstanceKey).sort(), ["PI-A", "PI-B"]);
    await makeProbe(async () => ({ merged: true, state: "closed" }))(job({ prerequisitePr: "o/r#7", subjectKey: "plan-1" }, "PI-A"), app);
    assertEquals(readParkedPrerequisites(data).map((p) => p.processInstanceKey), ["PI-B"], "PI-B is still parked");
  });
});

test("a parked edge whose owning wait was cancelled leaves /status; a live wait with NO lifecycle fact stays", async () => {
  await withApp(async (data) => {
    const app = { data, log } as never;
    const open = makeProbe(async () => ({ merged: false, state: "open" }));
    for (const pi of ["PI-live", "PI-nofact", "PI-term", "PI-done"]) await open(job({ prerequisitePr: "o/r#7", subjectKey: pi }, pi), app);
    instanceState(data, "PI-live", "ACTIVE");
    instanceState(data, "PI-term", "TERMINATED");
    instanceState(data, "PI-done", "COMPLETED");
    // Urban's reconciler records terminal facts only (review #1392): a live wait usually has NO row.
    assertEquals(readParkedPrerequisites(data).map((p) => p.processInstanceKey), ["PI-live", "PI-nofact"]);
  });
});

test("review #1392: /status reports the OWNING run key (the helper's root) to cancel, not only the helper", async () => {
  await withApp(async (data) => {
    let root: string | undefined = "ROOT-9";
    const engine = { searchProcessInstances: async () => [{ rootProcessInstanceKey: root }] };
    const app = { data, log, engine } as never;
    const probe = makeProbe(async () => ({ merged: false, state: "open" }));
    await probe(job({ prerequisitePr: "o/r#7", subjectKey: "o/r#100" }, "PI-wait"), app);
    assertEquals(readParkedPrerequisites(data).map((p) => [p.processInstanceKey, p.runKey]), [["PI-wait", "ROOT-9"]]);
    root = undefined; // a later probe that cannot resolve the root keeps the recorded one
    await probe(job({ prerequisitePr: "o/r#7", subjectKey: "o/r#100" }, "PI-wait"), app);
    assertEquals(readParkedPrerequisites(data)[0].runKey, "ROOT-9");
  });
});

test("review #1392: an engine read failure or no engine leaves runKey null without failing the probe", async () => {
  await withApp(async (data) => {
    const engine = {
      searchProcessInstances: async () => {
        throw new Error("down");
      },
    };
    const probe = makeProbe(async () => ({ merged: false, state: "open" }));
    assertEquals(await probe(job({ prerequisitePr: "o/r#7", subjectKey: "o/r#1" }, "PI-a"), { data, log, engine } as never), { prerequisiteState: "open", wakeKey: "dependency:o/r#7" });
    assertEquals(readParkedPrerequisites(data)[0].runKey, null);
  });
});

test("review #1392: a settled edge is terminal — a late stale probe never re-parks or overwrites it", async () => {
  await withApp(async (data) => {
    const edge = { subjectKey: "o/r#1", dependsOnKey: "o/r#7", processKey: "PI-late" };
    recordPrerequisite(data, edge);
    settlePrerequisite(data, { ...edge, state: "timed_out", reason: "final" });
    // The stale, boundary-interrupted probe finishes after the last-attempt verdict.
    recordPrerequisite(data, edge);
    settlePrerequisite(data, { ...edge, state: "merged" });
    const rows = data.source().db.all<{ state: string; reason: string | null }>(
      "SELECT state, reason FROM feature_prerequisites WHERE subject_key = ? AND depends_on_key = ? AND process_key = ?",
      [edge.subjectKey, edge.dependsOnKey, edge.processKey],
    );
    assertEquals(rows.map((r) => ({ state: r.state, reason: r.reason })), [{ state: "timed_out", reason: "final" }]);
    assertEquals(readParkedPrerequisites(data).length, 0);
  });
});

test("review #1392: a redelivered probe replays the persisted terminal verdict instead of the latest read", async () => {
  await withApp(async (data) => {
    const app = { data, log } as never;
    const v = { prerequisitePr: "o/r#7", subjectKey: "o/r#1" };
    // closed → completion lost → parent reopened → redelivery must still escalate as closed.
    const first = await makeProbe(async () => ({ merged: false, state: "closed" }))(job(v, "PI-r"), app);
    const again = await makeProbe(async () => ({ merged: false, state: "open" }))(job(v, "PI-r"), app);
    assertEquals(again, first);
    // merged → lost ack → redelivery under an unreadable parent still resumes with the nudge.
    const m1 = await makeProbe(async () => ({ merged: true, state: "closed" }))(job(v, "PI-m"), app);
    const m2 = await makeProbe(async () => null)(job(v, "PI-m"), app);
    assertEquals(m2, m1);
    // timed_out → lost ack → redelivery (not last attempt) still escalates as timed_out.
    const t1 = await makeProbe(async () => ({ merged: false, state: "open" }))(job({ ...v, lastAttempt: true }, "PI-t"), app);
    const t2 = await makeProbe(async () => ({ merged: false, state: "open" }))(job(v, "PI-t"), app);
    assertEquals(t2, t1);
    assertEquals(readParkedPrerequisites(data).length, 0);
  });
});

test("review #1392: a redelivered timed_out probe replays the persisted UNKNOWN-state question", async () => {
  await withApp(async (data) => {
    const app = { data, log } as never;
    const v = { prerequisitePr: "o/r#7", subjectKey: "o/r#1" };
    // last attempt: GitHub unreadable → timed_out with UNKNOWN evidence; completion lost.
    const t1 = await makeProbe(async () => null)(job({ ...v, lastAttempt: true }, "PI-u"), app);
    assert(String(t1.question).includes("UNKNOWN"));
    // redelivery reads a (stale) open state — must not turn UNKNOWN into "has not merged".
    const t2 = await makeProbe(async () => ({ merged: false, state: "open" }))(job(v, "PI-u"), app);
    assertEquals(t2, t1);
    const t3 = await makeProbe(async () => null)(job({ ...v, lastAttempt: true }, "PI-u"), app);
    assertEquals(t3, t1);
  });
});
