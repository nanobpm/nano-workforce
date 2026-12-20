import assert from "node:assert/strict";
import test from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import type { DeliveryOwnerReaders } from "./issueOwnership.ts";
import { isLiveDeliveryOwner } from "./issueOwnership.ts";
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

// Issue #1511 review: an ended exact-case incarnation must not hide a live other-case one.
test("caseInsensitiveOwnerReaders prefers a live variant over an ended exact match", async () => {
  const stored: Record<string, string[]> = { plans: ["owner/repo#7", "Owner/Repo#7"], feature_runs: ["owner/repo#7", "Owner/Repo#7"] };
  const db = {
    all: (sql: string, params: unknown[]) => {
      const table = sql.includes("FROM plans") ? "plans" : "feature_runs";
      const col = table === "plans" ? "plan_key" : "feature_key";
      const k = String(params[0]);
      return stored[table]
        .filter((v) => v.toLowerCase() === k.toLowerCase())
        .sort((a, b) => Number(b === k) - Number(a === k))
        .map((v) => ({ [col]: v }));
    },
  };
  const data = { source: () => ({ db }) } as unknown as DataLayer;
  const live = (k: string): boolean => k === "Owner/Repo#7";
  const base: DeliveryOwnerReaders = {
    plan: async (k) => ({ derived_status: live(k) ? "running" : "completed", process_key: "1" }),
    run: async (k) => ({ derived_status: live(k) ? "running" : "completed", process_key: "1" }),
    pr: async () => undefined,
    planActive: ["running"],
    runActive: ["running"],
    prActive: [],
  };
  const r = caseInsensitiveOwnerReaders(data, base);
  assert.equal((await r.plan("owner/repo#7"))?.derived_status, "running");
  assert.equal((await r.run("owner/repo#7"))?.derived_status, "running");
});

// Closer-look on 631d155: two converging variants — the exact-case one's PR ended, the other's is live.
test("caseInsensitiveOwnerReaders prefers a converging variant whose PR is active and keyed", async () => {
  const stored: Record<string, string[]> = { plans: [], feature_runs: ["owner/repo#7", "Owner/Repo#7"] };
  const db = {
    all: (sql: string, params: unknown[]) => {
      const table = sql.includes("FROM plans") ? "plans" : "feature_runs";
      const col = table === "plans" ? "plan_key" : "feature_key";
      const k = String(params[0]);
      return stored[table]
        .filter((v) => v.toLowerCase() === k.toLowerCase())
        .sort((a, b) => Number(b === k) - Number(a === k))
        .map((v) => ({ [col]: v }));
    },
  };
  const data = { source: () => ({ db }) } as unknown as DataLayer;
  const base: DeliveryOwnerReaders = {
    plan: async () => undefined,
    run: async (k) => ({ derived_status: "converging", process_key: "1", pr_key: k === "Owner/Repo#7" ? "o/r#2" : "o/r#1" }),
    pr: async (k) => (k === "o/r#2" ? { derived_status: "watching", process_key: "9" } : { derived_status: "merged", process_key: "8" }),
    planActive: [],
    runActive: ["running"],
    prActive: ["watching"],
  };
  assert.equal(await isLiveDeliveryOwner("owner/repo#7", caseInsensitiveOwnerReaders(data, base)), true);
});

// Review on 8057854: a known-terminal exact-case PR must not hide a variant whose PR row is unreadable.
test("caseInsensitiveOwnerReaders ranks unknown PR ownership above a confirmed-dead PR", async () => {
  const stored = ["owner/repo#7", "Owner/Repo#7"];
  const db = {
    all: (_sql: string, params: unknown[]) => {
      const k = String(params[0]);
      return stored
        .filter((v) => v.toLowerCase() === k.toLowerCase())
        .sort((a, b) => Number(b === k) - Number(a === k))
        .map((v) => ({ feature_key: v }));
    },
  };
  const data = { source: () => ({ db }) } as unknown as DataLayer;
  const base: DeliveryOwnerReaders = {
    plan: async () => undefined,
    run: async (k) => ({ derived_status: "converging", process_key: "1", pr_key: k === "owner/repo#7" ? "pr-merged" : "pr-missing" }),
    pr: async (k) => (k === "pr-merged" ? { derived_status: "merged", process_key: "2" } : undefined),
    planActive: [],
    runActive: [],
    prActive: ["open"],
  };
  assert.equal(await isLiveDeliveryOwner("owner/repo#7", caseInsensitiveOwnerReaders(data, base)), null);
});
