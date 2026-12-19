// Unit coverage for pr.record-pr-abandoned (issue #1318): a PR convergence run abandoned at the
// lock-drain escalation must persist `abandoned` on its own incarnation, never on a reopened run or a
// terminal row.
import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import handler, { PR_LOCK_ABANDONED_OUTCOME } from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: tiny SQL double for the guarded CAS
function fakeApp(row: Record<string, unknown>): any {
  return {
    data: {
      open: () => ({
        exec: (_sql: string, [outcome, , key, pk]: unknown[]) => {
          if (row.pr_key === key && row.process_key === pk && row.status !== "merged" && row.status !== "abandoned") {
            Object.assign(row, { status: "abandoned", outcome });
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

test("record-pr-abandoned: folds the owning live PR run to abandoned with the lock outcome", async () => {
  const row = { pr_key: "o/r#1", process_key: "pi-1", status: "converging", outcome: null };
  await handler(job({ prKey: "o/r#1" }), fakeApp(row));
  assertEquals(row.status, "abandoned");
  assertEquals(row.outcome, PR_LOCK_ABANDONED_OUTCOME);
});

test("record-pr-abandoned: never clobbers a reopened incarnation or a terminal row", async () => {
  const other = { pr_key: "o/r#1", process_key: "pi-2", status: "converging", outcome: null };
  await handler(job({ prKey: "o/r#1" }), fakeApp(other));
  assertEquals(other.status, "converging");
  const merged = { pr_key: "o/r#1", process_key: "pi-1", status: "merged", outcome: "x" };
  await handler(job({ prKey: "o/r#1" }), fakeApp(merged));
  assertEquals(merged.status, "merged");
});

test("record-pr-abandoned: fails fast without prKey or processInstanceKey", async () => {
  await assertRejects(() => Promise.resolve(handler(job({}), fakeApp({}))));
  await assertRejects(() => Promise.resolve(handler(job({ prKey: "o/r#1" }, null), fakeApp({}))));
});
