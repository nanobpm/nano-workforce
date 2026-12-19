// Unit coverage for pr.record-feature-abandoned (issue #1244, PR #1304 review): an abandoned
// readiness preflight must persist `abandoned`, never fall through to the completion fold's `skipped`.
import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import handler, { abandonedLabelFor, LOCK_ABANDONED_LABEL, READINESS_ABANDONED_LABEL } from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: tiny SQL double for the guarded CAS
function fakeApp(row: Record<string, unknown> | null): any {
  return {
    row,
    data: {
      open: () => ({
        exec: (_sql: string, [status, label, , key, pk, expect]: unknown[]) => {
          if (row && row.feature_key === key && row.process_key === pk && row.status === expect) {
            Object.assign(row, { status, delivery_label: label });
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

test("record-feature-abandoned: folds the owning running run to abandoned", async () => {
  const row = { feature_key: "o/r#1", process_key: "pi-1", status: "running", delivery_label: null };
  await handler(job({ featureKey: "o/r#1" }), fakeApp(row));
  assertEquals(row.status, "abandoned");
  assertEquals(row.delivery_label, READINESS_ABANDONED_LABEL);
});

test("record-feature-abandoned: never clobbers a re-seeded incarnation (different process_key)", async () => {
  const row = { feature_key: "o/r#1", process_key: "pi-2", status: "running", delivery_label: null };
  await handler(job({ featureKey: "o/r#1" }), fakeApp(row));
  assertEquals(row.status, "running");
});

test("record-feature-abandoned: fails fast without featureKey", async () => {
  await assertRejects(() => Promise.resolve(handler(job({}), fakeApp(null))));
});

test("abandonedLabelFor: the lock-drain edge gets its own label (issue #1318)", () => {
  assertEquals(abandonedLabelFor("lock"), LOCK_ABANDONED_LABEL);
  assertEquals(abandonedLabelFor(undefined), READINESS_ABANDONED_LABEL);
});
