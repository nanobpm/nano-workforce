// Unit coverage for pr.record-plan-abandoned (issue #1318, PR #1504 review): a plan abandoned at the
// lock-drain escalation must persist `abandoned`, never be folded to `done` by the taskless reconciler.
import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { PLAN_LOCK_ABANDONED_OUTCOME, PLAN_READINESS_ABANDONED_OUTCOME } from "../../app/plan.ts";
import { noopLog } from "../../test/log.ts";
import handler from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: tiny SQL double for the guarded CAS
function fakeApp(row: Record<string, unknown>): any {
  return {
    data: {
      open: () => ({
        exec: (_sql: string, [status, outcome, , key, pk, ...live]: unknown[]) => {
          if (row.plan_key === key && row.process_key === pk && live.includes(row.status)) {
            Object.assign(row, { status, outcome });
            return Promise.resolve({ changed: 1 });
          }
          return Promise.resolve({ changed: 0 });
        },
      }),
    },
    log: noopLog(),
  };
}

// biome-ignore lint/suspicious/noExplicitAny: job double
const job = (vars: Record<string, unknown>, pik: unknown = "pi-1"): any => ({ variables: vars, processInstanceKey: pik });

test("record-plan-abandoned: folds the owning live plan to abandoned with the lock outcome", async () => {
  for (const status of ["planning", "dispatched"]) {
    const row = { plan_key: "p1", process_key: "pi-1", status, outcome: null };
    await handler(job({ planKey: "p1" }), fakeApp(row));
    assertEquals(row.status, "abandoned");
    assertEquals(row.outcome, PLAN_LOCK_ABANDONED_OUTCOME);
  }
});

test("record-plan-abandoned: never clobbers a re-seeded incarnation or a terminal row", async () => {
  const other = { plan_key: "p1", process_key: "pi-2", status: "planning", outcome: null };
  await handler(job({ planKey: "p1" }), fakeApp(other));
  assertEquals(other.status, "planning");
  const done = { plan_key: "p1", process_key: "pi-1", status: "done", outcome: "x" };
  await handler(job({ planKey: "p1" }), fakeApp(done));
  assertEquals(done.status, "done");
});

test("record-plan-abandoned: fails fast without planKey or processInstanceKey", async () => {
  await assertRejects(() => Promise.resolve(handler(job({}), fakeApp({}))));
  await assertRejects(() => Promise.resolve(handler(job({ planKey: "p1" }, null), fakeApp({}))));
});

test("record-plan-abandoned: a readiness-preflight abandon carries the readiness outcome (issue #1303)", async () => {
  const row = { plan_key: "p1", process_key: "pi-1", status: "planning", outcome: null };
  await handler(job({ planKey: "p1", abandonReason: "readiness" }), fakeApp(row));
  assertEquals(row.status, "abandoned");
  assertEquals(row.outcome, PLAN_READINESS_ABANDONED_OUTCOME);
});
