// Tests for app/prTermination.ts — split out of app/service.test.ts (issue #1473).

import { withTrackingViews } from "../test/trackingViews.ts";
import { abandonClosedPr } from "./prTermination.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#test-assert";
import { test } from "node:test";
import { memOpen, memTable } from "../test/serviceHarness.ts";
import { serialTx } from "./serialTx.ts";


// #352 review: `abandonClosedPr` must be genuinely idempotent. It is reached from BOTH observers of a
// closed-unmerged member (merge worker + wave gate) and can be retried by the poller, so an
// unconditional `merges` insert would spam the audit with duplicate `outcome:"abandoned"/method:
// "pr-closed"` rows and skew reporting. Re-running it re-stamps the terminal status but writes the
// audit row only once.
test("abandonClosedPr is idempotent — the terminal merges audit row is written at most once (#352)", async () => {
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [{ pr_key: "owner/repo#70", status: "converging" }], key: "pr_key" },
    plan_tasks: { rows: [{ id: "owner/repo#67:b", plan_key: "owner/repo#67", wave: 2, status: "opened", pr_key: "owner/repo#70" }], key: "id" },
    merges: { rows: [], key: "id" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;

  await abandonClosedPr(data, "owner/repo#70", "closed without merging");
  await abandonClosedPr(data, "owner/repo#70", "closed without merging"); // retry / second observer

  // Terminal status re-stamped, but exactly one audit row despite two calls.
  assertEquals(stores.pull_requests.rows.find((r) => r.pr_key === "owner/repo#70")?.status, "abandoned");
  assertEquals(stores.plan_tasks.rows.find((r) => r.id === "owner/repo#67:b")?.status, "abandoned");
  assertEquals(stores.merges.rows.length, 1, "no duplicate abandoned/pr-closed audit rows on retry");
  assertEquals((stores.merges.rows[0] as any).method, "pr-closed");
});

// #1023 review (previously-missed advisory app/service.ts:1979): the PR row's `abandoned` status is
// the completion marker `hasPendingTerminalFinalization` keys on, so `abandonClosedPr` must write it
// LAST. If a plan_tasks update fails, the PR row must stay non-final so a later pass retries.
test("abandonClosedPr leaves the PR row non-final when a plan_tasks update fails (#1023)", async () => {
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [{ pr_key: "owner/repo#72", status: "converging" }], key: "pr_key" },
    plan_tasks: { rows: [{ id: "owner/repo#67:d", plan_key: "owner/repo#67", wave: 1, status: "opened", pr_key: "owner/repo#72" }], key: "id" },
    merges: { rows: [], key: "id" },
  };
  let failTasks = true;
  const base = withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key));
  const data = {
    table: (name: string, key: string) => {
      const tbl: any = base(name, key);
      if (name !== "plan_tasks") return tbl;
      return { ...tbl, find: tbl.find.bind(tbl), update: async (id: any, patch: any) => {
        if (failTasks) throw new Error("boom: task update failed");
        return tbl.update(id, patch);
      } };
    },
    open: () => memOpen(stores),
  } as any;

  await assertRejects(() => abandonClosedPr(data, "owner/repo#72", "closed without merging"));
  assertEquals(stores.pull_requests.rows.find((r) => r.pr_key === "owner/repo#72")?.status, "converging", "PR row not marked final before task bookkeeping");
  failTasks = false;
  await abandonClosedPr(data, "owner/repo#72", "closed without merging");
  assertEquals(stores.plan_tasks.rows.find((r) => r.id === "owner/repo#67:d")?.status, "abandoned");
  assertEquals(stores.pull_requests.rows.find((r) => r.pr_key === "owner/repo#72")?.status, "abandoned");
  assertEquals(stores.merges.rows.length, 1);
});

// #352 review (suppressed advisory app/service.ts:863): `abandonClosedPr` writes the terminal
// `merges` audit row — an FK child of `pull_requests.pr_key` — and must not assume the parent row
// exists. The merge-worker caller pre-heals with `ensurePr`, but the wave-gate self-heal path
// (`pollWaveGatesImpl`) does NOT, so in an engine/app.db desync the canonical writer could observe a
// closed member whose `pull_requests` row is missing and hit a `FOREIGN KEY constraint failed`,
// wedging the poller pass. The canonical writer must self-heal the parent (idempotent `ensurePr`)
// before the FK-child insert, symmetrically for BOTH callers. Read-model witness: with a missing
// parent row the old code's `prs.update` was a silent no-op, so the PR was never reconciled terminal.
test("abandonClosedPr self-heals a missing pull_requests parent row before the FK-child audit insert (#352)", async () => {
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [], key: "pr_key" }, // desync: parent row is MISSING
    plan_tasks: { rows: [{ id: "owner/repo#67:c", plan_key: "owner/repo#67", wave: 3, status: "opened", pr_key: "owner/repo#71" }], key: "id" },
    merges: { rows: [], key: "id" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;

  await abandonClosedPr(data, "owner/repo#71", "closed without merging");

  // The parent row is reconstructed AND flipped terminal, so the FK-child audit row has a parent.
  const parent = stores.pull_requests.rows.find((r) => r.pr_key === "owner/repo#71");
  assertEquals(parent?.status, "abandoned", "missing parent pull_requests row is self-healed and reconciled terminal");
  assertEquals(parent?.repo, "owner/repo", "reconstructed parent carries the parsed repo");
  assertEquals(parent?.number, 71, "reconstructed parent carries the parsed number");
  assertEquals(stores.plan_tasks.rows.find((r) => r.id === "owner/repo#67:c")?.status, "abandoned");
  assertEquals(stores.merges.rows.length, 1, "terminal audit row written once");
});

// #352 review (suppressed advisory app/service.ts:861): the self-heal only runs when `parsePr(prKey)`
// succeeds, so a MALFORMED prKey (engine/app.db desync, a process-variable regression) would skip
// the heal yet still reach `merges.insert` — which, with a missing parent, fails with an opaque
// `FOREIGN KEY constraint failed`, the exact incident this helper exists to prevent. The canonical
// writer must fail closed with a clear, actionable error naming the bad key, not leak an FK incident.
test("abandonClosedPr rejects a malformed prKey with a clear error before any FK-child insert (#352)", async () => {
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [], key: "pr_key" },
    plan_tasks: { rows: [], key: "id" },
    merges: { rows: [], key: "id" },
  };
  const data = {
    table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
    open: () => memOpen(stores),
  } as any;

  const err = await assertRejects(() => abandonClosedPr(data, "not-a-valid-pr-key", "closed without merging"));
  assertStringIncludes((err as Error).message, "malformed prKey");
  assertStringIncludes((err as Error).message, "not-a-valid-pr-key");
  // No audit row and no terminal side effects leaked before the guard fired.
  assertEquals(stores.merges.rows.length, 0, "no FK-child audit insert attempted on a malformed prKey");
  assertEquals(stores.pull_requests.rows.length, 0, "no parent row written on a malformed prKey");
});

// PR #1791 review: a closed observation taken for one run must never abandon a replacement owner, and the
// ownership check is atomic with ALL terminal bookkeeping (audit, tasks, PR row).
test("abandonClosedPr leaves a replacement owner's row, tasks and audit untouched", async () => {
  const pr = { pr_key: "owner/repo#70", status: "converging", process_key: "p2" };
  const task = { id: "owner/repo#67:b", plan_key: "owner/repo#67", wave: 2, status: "opened", pr_key: "owner/repo#70" };
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [pr], key: "pr_key" },
    plan_tasks: { rows: [task], key: "id" },
    merges: { rows: [], key: "id" },
  };
  const data = { table: withTrackingViews((n: string, k: string) => memTable(stores[n]?.rows ?? [], stores[n]?.key ?? k)), open: () => memOpen(stores) } as any;
  assertEquals(await abandonClosedPr(data, "owner/repo#70", "closed", { expectedOwner: "p1" }), false);
  assertEquals(pr.status, "converging", "the replacement's row never flips terminal");
  assertEquals(task.status, "opened", "the live member's task stays a wave target");
  assertEquals(stores.merges.rows.length, 0, "no terminal audit for a live run");
});

test("abandonClosedPr serialises against a concurrent resubmission — it never lands between the abandon's writes", async () => {
  const pr = { pr_key: "owner/repo#70", status: "converging", process_key: "p1" };
  const task = { id: "owner/repo#67:b", plan_key: "owner/repo#67", wave: 2, status: "opened", pr_key: "owner/repo#70" };
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [pr], key: "pr_key" },
    plan_tasks: { rows: [task], key: "id" },
    merges: { rows: [], key: "id" },
  };
  const seenAtResubmit: string[] = [];
  let resubmit: Promise<unknown> = Promise.resolve();
  const table = withTrackingViews((name: string, key: string) => {
    const t = memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key);
    if (name !== "merges") return t;
    // A resubmission races in as the abandon writes its audit row: it re-points the owner in its own tx.
    return { ...t, insert: async (row: any) => {
      resubmit = serialTx(data.open(), async () => { seenAtResubmit.push(task.status, pr.status); pr.process_key = "p2"; pr.status = "converging"; });
      return t.insert(row);
    } };
  });
  const data: any = { table, open: () => memOpen(stores) };
  assertEquals(await abandonClosedPr(data, "owner/repo#70", "closed", { expectedOwner: "p1" }), true);
  await resubmit;
  assertEquals(seenAtResubmit, ["abandoned", "abandoned"], "the resubmission only runs after every abandon write committed");
});

test("abandonClosedPr abandons when the expected owner still owns the row", async () => {
  const pr = { pr_key: "owner/repo#70", status: "converging", process_key: "p1" };
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [pr], key: "pr_key" },
    plan_tasks: { rows: [], key: "id" },
    merges: { rows: [], key: "id" },
  };
  const data = { table: withTrackingViews((n: string, k: string) => memTable(stores[n]?.rows ?? [], stores[n]?.key ?? k)), open: () => memOpen(stores) } as any;
  assertEquals(await abandonClosedPr(data, "owner/repo#70", "closed", { expectedOwner: "p1" }), true);
  assertEquals(pr.status, "abandoned");
});

// PR #1791 review: a closed observation of an OWNERLESS row carries an explicit `null` expectation, so an
// owner enrolled since the observation is never abandoned.
test("abandonClosedPr with a null expected owner leaves a newly enrolled owner untouched", async () => {
  const pr = { pr_key: "owner/repo#70", status: "converging", process_key: "p-new" };
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows: [pr], key: "pr_key" },
    plan_tasks: { rows: [], key: "id" },
    merges: { rows: [], key: "id" },
  };
  const data = { table: withTrackingViews((n: string, k: string) => memTable(stores[n]?.rows ?? [], stores[n]?.key ?? k)), open: () => memOpen(stores) } as any;
  assertEquals(await abandonClosedPr(data, "owner/repo#70", "closed", { expectedOwner: null }), false);
  assertEquals(pr.status, "converging");
  pr.process_key = null as any;
  assertEquals(await abandonClosedPr(data, "owner/repo#70", "closed", { expectedOwner: null }), true, "still ownerless → abandoned");
});
