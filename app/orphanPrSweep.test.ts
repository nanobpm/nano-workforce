// Issue #1221: the orphan-PR sweep surfaces open nwf PRs that no live loop owns.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import type { OpenPrSummary } from "./github.ts";
import { classifyOrphans, featureEscalationsOrphanStore, hasNwfMarker, ORPHAN_SWEEP_LEDGER_KEY, pollOrphanPrSweep, resetOrphanSweepState } from "./orphanPrSweep.ts";

/** In-memory feature_escalations double (findOne/insert with exact-match where). */
function memTable() {
  const rows: Record<string, unknown>[] = [];
  return {
    rows,
    findOne: async (w: Record<string, unknown>) => rows.find((r) => Object.entries(w).every(([k, v]) => r[k] === v)),
    insert: async (r: Record<string, unknown>) => (rows.push(r), r),
  };
}

const pr = (number: number, over: Partial<OpenPrSummary> = {}): OpenPrSummary => ({
  number,
  url: `https://github.com/o/r/pull/${number}`,
  headRef: `feat/issue-${number}`,
  body: "",
  createdAt: "2026-08-01T00:00:00Z",
  ...over,
});

test("#1221 hasNwfMarker: feat/issue-* branch, agent marker, or issue-link marker", () => {
  assert.equal(hasNwfMarker({ headRef: "feat/issue-1134", body: "" }), true);
  assert.equal(hasNwfMarker({ headRef: "x", body: "hi\n<!-- nano-agent -->" }), true);
  assert.equal(hasNwfMarker({ headRef: "x", body: "<!-- nwf:pr-linked:#3 u -->" }), true);
  assert.equal(hasNwfMarker({ headRef: "human-branch", body: "a human PR" }), false);
});

test("#1221 classifyOrphans: merged-but-open and untracked are orphans; live and converged are owned", () => {
  const open = [pr(1137), pr(2), pr(3), pr(4), pr(5, { headRef: "human", body: "" })];
  const rows = [
    { pr_key: "o/r#1137", derived_status: "merged" },
    { pr_key: "o/r#2", derived_status: "converging" },
    { pr_key: "o/r#3", derived_status: "converged" },
  ];
  const got = classifyOrphans("o/r", open, rows);
  assert.deepEqual(
    got.map((o) => o.prKey),
    ["o/r#1137", "o/r#4"],
  );
  assert.match(got[0].reason, /recorded "merged" but it is still OPEN/);
});

test("#1221 pollOrphanPrSweep raises ONE escalation per distinct orphan set, throttled", async () => {
  resetOrphanSweepState();
  const created: { processDefinitionId: string; variables: Record<string, unknown> }[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine double
  const engine: any = { createInstance: async (a: any) => (created.push(a), { processInstanceKey: "1" }) };
  const rows = async () => [{ pr_key: "o/r#1137", derived_status: "merged", repo: "o/r" }];
  const table = memTable();
  const store = featureEscalationsOrphanStore(table);
  let t = 1_000;
  const deps = { listOpen: async () => [pr(1137)], now: () => t };
  const first = await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps);
  assert.equal(first?.length, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].processDefinitionId, "human-escalation");
  assert.match(String(created[0].variables.question), /https:\/\/github\.com\/o\/r\/pull\/1137/);
  assert.equal(await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps), null, "throttled within the interval");
  t += 7 * 60 * 60 * 1000;
  await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps);
  assert.equal(created.length, 1, "an unchanged orphan set is not re-escalated");
});

test("#1224 review: the escalation dedupe survives a restart and the question is readable by instance key", async () => {
  resetOrphanSweepState();
  let n = 0;
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine double
  const engine: any = { createInstance: async () => ({ processInstanceKey: String(++n) }) };
  const rows = async () => [{ pr_key: "o/r#7", derived_status: "merged", repo: "o/r" }];
  const table = memTable();
  const store = featureEscalationsOrphanStore(table);
  const deps = { listOpen: async () => [pr(7)], now: () => 1 };
  await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps);
  assert.equal(n, 1);
  const q = table.rows.find((r) => r.feature_key === "1");
  assert.match(String(q?.question), /https:\/\/github\.com\/o\/r\/pull\/7/);
  assert.ok(table.rows.some((r) => r.feature_key === ORPHAN_SWEEP_LEDGER_KEY && r.job_key === "o/r#7"));
  resetOrphanSweepState(); // simulated restart: in-memory throttle gone, durable ledger remains
  await pollOrphanPrSweep(rows, engine, store, "", "PT24H", deps);
  assert.equal(n, 1, "an unchanged orphan set is not re-escalated after a restart");
});

test("#1224 review: a failed repo read escalates nothing and records no fingerprint", async () => {
  const created: unknown[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: minimal engine double
  const engine: any = { createInstance: async (a: unknown) => (created.push(a), { processInstanceKey: "9" }) };
  const rows = async () => [
    { pr_key: "a/x#1", derived_status: "merged", repo: "a/x" },
    { pr_key: "b/y#2", derived_status: "merged", repo: "b/y" },
  ];
  const table = memTable();
  const store = featureEscalationsOrphanStore(table);
  for (const failing of [
    async (repo: string) => (repo === "b/y" ? Promise.reject(new Error("boom")) : [pr(1)]),
    async (repo: string) => (repo === "b/y" ? null : [pr(1)]),
  ]) {
    resetOrphanSweepState();
    assert.equal(await pollOrphanPrSweep(rows, engine, store, "", "PT24H", { listOpen: failing, now: () => 1 }), null);
  }
  assert.equal(created.length, 0);
  assert.equal(table.rows.length, 0);
});
