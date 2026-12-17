import assert from "node:assert/strict";
import { test } from "node:test";
import { settlePrecheckedFeatureRun, settleSkippedFeatureRun } from "../../app/feature.ts";

// A minimal store whose exec honours the CAS predicate, so a re-seed between read and write is modelled.
function store(rows: Array<Record<string, unknown>>) {
  return {
    open: () => ({
      exec: (sql: string, params: unknown[]) => {
        assert.match(sql, /WHERE "feature_key" = \? AND "process_key" = \?$/);
        const [outcome, label, updated_at, fk, pk] = params;
        let changed = 0;
        for (const r of rows) {
          if (r.feature_key === fk && r.process_key === pk) {
            Object.assign(r, { status: "skipped", outcome, delivery_label: label, updated_at });
            changed += 1;
          }
        }
        return Promise.resolve({ changed });
      },
      query: (_sql: string, params: unknown[]) => Promise.resolve(rows.filter((r) => r.feature_key === params[0])),
    }),
  } as unknown as Parameters<typeof settleSkippedFeatureRun>[0];
}

test("delivery-precheck: settles only the job's own run incarnation, atomically (#1254 review)", async () => {
  const rows: Array<Record<string, unknown>> = [{ feature_key: "o/r#1", process_key: "42", status: "running" }];
  assert.equal(await settleSkippedFeatureRun(store(rows), "o/r#1", "42", "ev", "already delivered"), true);
  assert.equal(rows[0].status, "skipped");
});

test("delivery-precheck: a replacement incarnation (new or NULL key) is never clobbered", async () => {
  for (const key of ["43", null]) {
    const rows: Array<Record<string, unknown>> = [{ feature_key: "o/r#1", process_key: key, status: "running" }];
    assert.equal(await settleSkippedFeatureRun(store(rows), "o/r#1", "42", "ev", "x"), false);
    assert.equal(rows[0].status, "running");
  }
});

test("delivery-precheck: an unknown job instance key fails closed without writing", async () => {
  const rows: Array<Record<string, unknown>> = [{ feature_key: "o/r#1", process_key: "", status: "running" }];
  assert.equal(await settleSkippedFeatureRun(store(rows), "o/r#1", "", "ev", "x"), false);
  assert.equal(rows[0].status, "running");
});

test("delivery-precheck: completion before key publication is deferred (retry), never dropped (PR #1258 review)", async () => {
  const rows: Array<Record<string, unknown>> = [{ feature_key: "o/r#1", process_key: null, status: "running" }];
  assert.equal(await settlePrecheckedFeatureRun(store(rows), "o/r#1", "42", "ev", "superseded"), "pending-key");
  assert.equal(rows[0]?.status, "running");
  rows[0] = { ...rows[0], process_key: "42" };
  assert.equal(await settlePrecheckedFeatureRun(store(rows), "o/r#1", "42", "ev", "superseded"), "settled");
  assert.equal(rows[0]?.delivery_label, "superseded");
});

test("delivery-precheck: a replacement incarnation or missing row is stale, not retried", async () => {
  assert.equal(await settlePrecheckedFeatureRun(store([{ feature_key: "o/r#1", process_key: "43" }]), "o/r#1", "42", "ev", "x"), "stale");
  assert.equal(await settlePrecheckedFeatureRun(store([]), "o/r#1", "42", "ev", "x"), "stale");
  assert.equal(await settlePrecheckedFeatureRun(store([{ feature_key: "o/r#1", process_key: null }]), "o/r#1", "", "ev", "x"), "stale");
});
