import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import handler from "./worker.ts";

// In-memory DataLayer.table shim backing `plan_trial_merges` for the audit helper.
function fakeApp() {
  const rows: any[] = [];
  let nextId = 1;
  const table = {
    async find(q: Record<string, unknown>) {
      return rows.filter((r) => Object.entries(q).every(([k, v]) => r[k] === v));
    },
    async insert(row: Record<string, unknown>) {
      const id = nextId++;
      rows.push({ id, ...row });
      return id;
    },
    async update(id: number, patch: Record<string, unknown>) {
      const r = rows.find((x) => x.id === id);
      if (r) Object.assign(r, patch);
    },
  };
  return { data: { table: (_n: string, _k: string) => table }, log: noopLog() };
}

// Red/green: task-local nulls do not clear process scope, so every per-attempt agent output the
// gate reads (verdict, coverage and baseline) must be cleared on the way out. Otherwise a rerun
// that omits `result` or `failing` reuses the previous attempt's and can skip escalation.
for (const result of ["suite-failed", "clean"]) {
  test(`record-trial-merge clears every per-attempt agent output (${result})`, async () => {
    const out: any = await handler({
      jobKey: "1",
      processInstanceKey: "2",
      variables: {
        planKey: "o/r#1",
        trialMergeWave: 1,
        result,
        failing: ["build"],
        regressed: [],
        inherited: ["build"],
        inheritedHeads: ["o/r#1"],
      },
    } as any, fakeApp() as any);
    for (const k of ["result", "failing", "regressed", "inherited", "inheritedHeads"]) {
      assertEquals(k in out && out[k] === null, true, `${k} must be cleared`);
    }
  });
}
