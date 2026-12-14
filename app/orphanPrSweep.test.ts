// Issue #1221: the orphan-PR sweep surfaces open nwf PRs that no live loop owns.
import { test } from "node:test";
import { strict as assert } from "node:assert";
import type { OpenPrSummary } from "./github.ts";
import { classifyOrphans, hasNwfMarker, pollOrphanPrSweep, resetOrphanSweepState } from "./orphanPrSweep.ts";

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
  let t = 1_000;
  const deps = { listOpen: async () => [pr(1137)], now: () => t };
  const first = await pollOrphanPrSweep(rows, engine, "", "PT24H", deps);
  assert.equal(first?.length, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].processDefinitionId, "human-escalation");
  assert.match(String(created[0].variables.question), /https:\/\/github\.com\/o\/r\/pull\/1137/);
  assert.equal(await pollOrphanPrSweep(rows, engine, "", "PT24H", deps), null, "throttled within the interval");
  t += 7 * 60 * 60 * 1000;
  await pollOrphanPrSweep(rows, engine, "", "PT24H", deps);
  assert.equal(created.length, 1, "an unchanged orphan set is not re-escalated");
});
