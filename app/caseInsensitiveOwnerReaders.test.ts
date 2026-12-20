import assert from "node:assert/strict";
import test from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import type { DeliveryOwnerReaders } from "./issueOwnership.ts";
import { caseInsensitiveOwnerReaders } from "./service.ts";

// Issue #1511 review: a gate probe on `owner/repo#7` must find a run stored as `Owner/Repo#7`.
test("caseInsensitiveOwnerReaders resolves plan/run keys to their stored case variant", async () => {
  const stored: Record<string, string[]> = { plans: [], feature_runs: ["Owner/Repo#7"] };
  const db = {
    all: (sql: string, params: unknown[]) => {
      const table = sql.includes("FROM plans") ? "plans" : "feature_runs";
      const col = table === "plans" ? "plan_key" : "feature_key";
      const k = String(params[0]).toLowerCase();
      return stored[table].filter((v) => v.toLowerCase() === k).map((v) => ({ [col]: v }));
    },
  };
  const data = { source: () => ({ db }) } as unknown as DataLayer;
  const seen: string[] = [];
  const base: DeliveryOwnerReaders = {
    plan: async (k) => (seen.push(`plan:${k}`), undefined),
    run: async (k) => (seen.push(`run:${k}`), undefined),
    pr: async () => undefined,
    planActive: [],
    runActive: [],
    prActive: [],
  };
  const r = caseInsensitiveOwnerReaders(data, base);
  await r.plan("owner/repo#7");
  await r.run("owner/repo#7");
  assert.deepEqual(seen, ["plan:owner/repo#7", "run:Owner/Repo#7"]);
});
