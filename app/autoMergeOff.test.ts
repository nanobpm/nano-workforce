// The deployment-wide `NANO_PR_AUTO_MERGE=0` switch (review-only mode), issues #826 and #916.
//
// `AUTO_MERGE` is read ONCE when app/serviceConfig.ts is first imported, and every poller-pass module
// shares that one instance. A fresh `import("./x.ts?bust")` re-evaluates only `x.ts`, not the config
// it imports, so the switched-off cases cannot share a process with the default-on tests. This file
// sets the env BEFORE its first app import (every app module is loaded dynamically below) so the
// whole module graph sees the switch off. (Split out of app/service.test.ts, issue #1473.)
process.env["NANO_PR_AUTO_MERGE"] = "0";

import { test } from "node:test";
import { assertEquals } from "#test-assert";

const { submitPr } = await import("./prSubmit.ts");
const { activePrs } = await import("./prProjection.ts");
const { memTable, withGithubOff, captureVars, adoptLoop } = await import("../test/serviceHarness.ts");
const { withTrackingViews } = await import("../test/trackingViews.ts");

test("human approval is pinned off when NANO_PR_AUTO_MERGE is off — the PR never merges (issue #826)", async () => {
  await withGithubOff(async () => {
    const fresh = captureVars();
    const pr15 = { repo: "owner/repo", number: 15, url: "https://github.com/owner/repo/pull/15", prKey: "owner/repo#15" };
    await submitPr(fresh.data, fresh.engine, pr15, [], 20, false, null, true);
    assertEquals(fresh.get()?.humanApproval, false, "no approval task for a merge that never happens");

    const live = adoptLoop("converging", "ACTIVE");
    const pr14 = { repo: "owner/repo", number: 14, url: "https://github.com/owner/repo/pull/14", prKey: "owner/repo#14" };
    await submitPr(live.data, live.engine, pr14, [], 20, false, null, true);
    assertEquals(live.narrowed, [], "nor is an adopted loop narrowed");
  });
});

/** The merge-policy projection for one PR row whose loop carries `vars` (mirrors app/mergeStatus.test.ts). */
async function mergeOf(vars: Record<string, unknown>) {
  const rows = [
    {
      pr_key: "owner/repo#1",
      repo: "owner/repo",
      number: 1,
      url: "https://github.com/owner/repo/pull/1",
      title: "t",
      status: "converging",
      current_round: 1,
      process_key: "PI-1",
      updated_at: "2024-01-01",
    },
  ];
  const stores: Record<string, { rows: any[]; key: string }> = {
    pull_requests: { rows, key: "pr_key" },
    user_tasks: { rows: [], key: "id" },
  };
  const data = {
    table: withTrackingViews((name: string, key = "") => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)),
  } as any;
  const engine = {
    searchVariables: (q: { processInstanceKey?: string; scopeKey?: string; name?: string }) =>
      Promise.resolve(
        Object.entries(vars)
          .filter(([name]) => q.name == null || name === q.name)
          .filter(() => (q.processInstanceKey ?? q.scopeKey ?? "PI-1") === "PI-1")
          .map(([name, v]) => ({ name, value: JSON.stringify(v), processInstanceKey: "PI-1", scopeKey: "PI-1" })),
      ),
  } as any;
  const [pr] = await activePrs(data, engine);
  return pr.merge;
}

test("merge policy: NANO_PR_AUTO_MERGE=0 blocks a requested merge as env, never a review-only one", async () => {
  const requested = await mergeOf({ autoMerge: true, humanApproval: true });
  assertEquals(requested, { requested: true, enabled: false, effective: false, blockedBy: "env", stale: false });
  const reviewOnly = await mergeOf({ autoMerge: false });
  assertEquals(reviewOnly, { requested: false, enabled: false, effective: false, blockedBy: null, stale: false });
});
