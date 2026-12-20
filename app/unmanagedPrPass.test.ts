// Tests for app/unmanagedPrPass.ts — split out of app/service.test.ts (issue #1473).

import { policySqlite } from "../test/policySqlite.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import { adoptUnmanagedPr } from "./unmanagedPrPass.ts";
import { assert, assertEquals, assertRejects } from "#test-assert";
import { test } from "node:test";
import { adoptFixture, memOpen, memTable, withGithubOff } from "../test/serviceHarness.ts";


// Issue #1223: Adopt reuses submitPr's per-prKey dedupe — adopting the same unmanaged PR twice (two
// operator clicks, or a click racing the auto-adopt pass) starts EXACTLY one loop, and drops the row.
test("adoptUnmanagedPr starts exactly one convergence loop and drops the unmanaged row (#1223)", async () => {
  await withGithubOff(async () => {
    const PR_KEY = "owner/repo#42";
    const stores: Record<string, { rows: any[]; key: string }> = {
      pull_requests: { rows: [], key: "pr_key" },
      escalations: { rows: [], key: "id" },
      pr_adjudications: { rows: [], key: "id" },
      pr_dependencies: { rows: [], key: "pr_key" },
      unmanaged_prs: { rows: [{ pr_key: PR_KEY, repo: "owner/repo" }], key: "pr_key" },
    };
    const data = { table: withTrackingViews((name: string, key: string) => memTable(stores[name]?.rows ?? [], stores[name]?.key ?? key)), open: () => memOpen(stores), source: policySqlite().source } as any;
    let calls = 0;
    const engine = {
      createInstance: async () => {
        const id = ++calls;
        await new Promise((r) => setTimeout(r, 5));
        return { processInstanceKey: `PI-${id}` };
      },
    } as any;
    const parsed = { repo: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42", prKey: PR_KEY };
    const results = await Promise.all([adoptUnmanagedPr(data, engine, parsed, undefined), adoptUnmanagedPr(data, engine, parsed, undefined)]);
    assertEquals(calls, 1, "two adopts of one PR create exactly one convergence instance");
    assertEquals(results.filter((r: any) => r.alreadyRunning === true).length, 1);
    assertEquals(stores.unmanaged_prs.rows.length, 0, "the adopted PR leaves the unmanaged list");
  });
});

test("adoptUnmanagedPr: a fresh adoption inherits the project autoResolveEscalations default (PR #1371 review)", async () => {
  const prev = process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
  process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = "true";
  try {
    await withGithubOff(async () => {
      const f = adoptFixture(null);
      await adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined, async () => null, async () => false);
      assertEquals(f.calls(), 1);
      assertEquals(f.stores.pull_requests.rows[0].auto_resolve_escalations, 1);
    });
  } finally {
    if (prev === undefined) delete process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT;
    else process.env.NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT = prev;
  }
});

test("adoptUnmanagedPr does not restart an already-converged PR (#1223 review)", async () => {
  await withGithubOff(async () => {
    const f = adoptFixture({ status: "converged", process_key: "PI-old", merge_requested: 0 });
    const r: any = await adoptUnmanagedPr(f.data, f.engine, f.parsed, true);
    assertEquals(r.alreadyRunning, true);
    assertEquals(f.calls(), 0, "no new loop for a converged PR");
    assertEquals(f.stores.pull_requests.rows[0].merge_requested, 0, "its converge-only intent is untouched");
  });
});

test("adoptUnmanagedPr restarts a locally-merged row GitHub still reports OPEN, but not a confirmed merge (#1223 review)", async () => {
  await withGithubOff(async () => {
    const stale = adoptFixture({ status: "merged", process_key: "PI-old", merged_at: "x" });
    await adoptUnmanagedPr(stale.data, stale.engine, stale.parsed, undefined, async () => null, async () => false);
    assertEquals(stale.calls(), 1, "an open PR with a stale local merged state is restarted");
    assertEquals(stale.stores.unmanaged_prs.rows.length, 0);
    assertEquals(
      stale.stores.merges.rows.map((r: any) => r.outcome),
      ["merged-contradicted", "queued"],
      "the contradicted merged audit is retired so the canonical derivation no longer reads `merged`",
    );
    const done = adoptFixture({ status: "merged", process_key: "PI-old", merged_at: "x" });
    const r: any = await adoptUnmanagedPr(done.data, done.engine, done.parsed, undefined, async () => null, async () => true);
    assertEquals(r.alreadyRunning, true, "a confirmed merge holds the replay guard");
    assertEquals(done.calls(), 0);
    assertEquals(done.stores.merges.rows[0].outcome, "merged", "a confirmed merge keeps its audit");
    // An UNKNOWN confirmation is a retryable error: no loop, no audit change, and the row stays listed.
    const unk = adoptFixture({ status: "merged", process_key: "PI-old", merged_at: "x" });
    await assertRejects(() => adoptUnmanagedPr(unk.data, unk.engine, unk.parsed, undefined, async () => null, async () => null), Error, "merge state");
    assertEquals(unk.calls(), 0);
    assertEquals(unk.stores.merges.rows[0].outcome, "merged");
    assertEquals(unk.stores.unmanaged_prs.rows.length, 1, "an unknown merge confirmation never drops the unmanaged row");
  });
});

test("#1379 automatic adoptUnmanagedPr re-checks releases under the lock, throws, and never clears a release", async () => {
  await withGithubOff(async () => {
    const releaseSql: string[] = [];
    const withReleases = (f: ReturnType<typeof adoptFixture>, released: string[]) => {
      const base = f.data.open;
      f.data.open = () => {
        const o = base();
        return {
          ...o,
          query: async (sql: string, params: any[] = []) => {
            if (/pr_releases/.test(sql)) return released.map((pr_key) => ({ pr_key }));
            if (/task_completions|feature_escalations/.test(sql)) return [];
            return o.query(sql, params);
          },
          exec: async (sql: string, params: any[] = []) => {
            if (/pr_releases/.test(sql)) {
              releaseSql.push(sql);
              return { changed: 0 };
            }
            return o.exec(sql, params);
          },
        };
      };
      return f;
    };
    // Released (a leave answer won during the preflight): no loop, a THROW so the scan keeps the row.
    const rel = withReleases(adoptFixture(null), ["owner/repo#43"]);
    await assertRejects(() => adoptUnmanagedPr(rel.data, rel.engine, rel.parsed, undefined, async () => null, async () => false, true), Error, "leave answer");
    assertEquals(rel.calls(), 0);
    assertEquals(rel.stores.unmanaged_prs.rows.length, 1, "the unmanaged row stays listed for a manual Adopt");
    // Not released: automatic enrollment starts the loop but writes NO convergence cutoff.
    const ok = withReleases(adoptFixture(null), []);
    await adoptUnmanagedPr(ok.data, ok.engine, ok.parsed, undefined, async () => null, async () => false, true);
    assertEquals(ok.calls(), 1);
    assertEquals(releaseSql.length, 0, "automatic adoption never clears a release");
    // The explicit (operator) door still re-enters the PR and clears releases.
    const manual = withReleases(adoptFixture(null), ["owner/repo#43"]);
    await adoptUnmanagedPr(manual.data, manual.engine, manual.parsed, undefined, async () => null, async () => false);
    assertEquals(manual.calls(), 1);
    assert(releaseSql.length > 0, "an explicit adopt clears the release");
  });
});

test("#1379 automatic adoptUnmanagedPr re-checks committed operator cancels under the lock (a cancel during the preflight wins)", async () => {
  await withGithubOff(async () => {
    const withCancels = (f: ReturnType<typeof adoptFixture>, cancelled: string[]) => {
      const base = f.data.open;
      f.data.open = () => {
        const o = base();
        return {
          ...o,
          query: async (sql: string, params: any[] = []) => {
            if (/run_cancellations/.test(sql)) return cancelled.map((k) => ({ k }));
            if (/pr_releases|task_completions|feature_escalations/.test(sql)) return [];
            return o.query(sql, params);
          },
        };
      };
      return f;
    };
    const can = withCancels(adoptFixture({ status: "abandoned", process_key: "PI-old" }), ["PI-old"]);
    await assertRejects(() => adoptUnmanagedPr(can.data, can.engine, can.parsed, undefined, async () => null, async () => false, true), Error, "cancelled by an operator");
    assertEquals(can.calls(), 0, "no loop replaces the cancelled process key");
    assertEquals(can.stores.pull_requests.rows[0].process_key, "PI-old");
    assertEquals(can.stores.unmanaged_prs.rows.length, 1, "the row stays listed for a manual Adopt");
    // An unrelated cancellation does not block, and the explicit door still restarts a cancelled PR.
    const other = withCancels(adoptFixture({ status: "abandoned", process_key: "PI-old" }), ["PI-x"]);
    await adoptUnmanagedPr(other.data, other.engine, other.parsed, undefined, async () => null, async () => false, true);
    assertEquals(other.calls(), 1);
    const manual = withCancels(adoptFixture({ status: "abandoned", process_key: "PI-old" }), ["PI-old"]);
    await adoptUnmanagedPr(manual.data, manual.engine, manual.parsed, undefined, async () => null, async () => false);
    assertEquals(manual.calls(), 1);
  });
});

test("adoptUnmanagedPr via an alternate-case reference drops the scan's row (#1223 review)", async () => {
  await withGithubOff(async () => {
    const f = adoptFixture(null);
    f.stores.unmanaged_prs.rows = [{ pr_key: "Owner/Repo#43", repo: "Owner/Repo" }];
    await adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined, async () => null);
    assertEquals(f.calls(), 1);
    assertEquals(f.stores.unmanaged_prs.rows.length, 0, "case-insensitive delete");
  });
});

test("adoptUnmanagedPr restarts a reconcile-orphaned row that keeps its dead process_key (#1223 review)", async () => {
  await withGithubOff(async () => {
    const f = adoptFixture({ status: "orphaned", process_key: "PI-dead" });
    const r: any = await adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined);
    assertEquals(f.calls(), 1, "a fresh loop is started");
    assertEquals(r.alreadyRunning === true, false);
    assertEquals(f.stores.unmanaged_prs.rows.length, 0, "dropped only once a loop owns it");
  });
});

test("adoptUnmanagedPr clears a previous run's stale auto-accept override for a new run (#1223 review)", async () => {
  await withGithubOff(async () => {
    const f = adoptFixture({ status: "abandoned", process_key: "PI-old" }, [{ subject_key: "owner/repo#43", after_rounds: 3 }]);
    await adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined);
    assertEquals(f.calls(), 1);
    assertEquals(f.policyRows().length, 0, "the new run inherits no stale override");
  });
});

// Issue #1223 review: a fork PR must be rejected BEFORE enrollment (capture-head throws for it), and the
// unmanaged row must stay listed so a human sees it.
test("adoptUnmanagedPr rejects a cross-repo (fork) PR and keeps it listed (#1223 review)", async () => {
  await withGithubOff(async () => {
    for (const headRepo of ["someone/repo", null]) {
      const f = adoptFixture(null);
      await assertRejects(
        () => adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined, async () => ({ headRef: "patch-1", headRepo })),
        Error,
        "fork",
      );
      assertEquals(f.calls(), 0, "no loop for a fork");
      assertEquals(f.stores.unmanaged_prs.rows.length, 1, "the fork stays in the unmanaged list");
    }
    // Issue #1441: a fork whose author allows maintainer edits IS adoptable (its workspace clones the fork).
    const pushable = adoptFixture(null);
    await adoptUnmanagedPr(pushable.data, pushable.engine, pushable.parsed, undefined, async () => ({ headRef: "patch-1", headRepo: "someone/repo", headDefaultBranch: "main", maintainerCanModify: true }));
    assertEquals(pushable.calls(), 1, "a pushable fork is adopted");
    const same = adoptFixture(null);
    await adoptUnmanagedPr(same.data, same.engine, same.parsed, undefined, async () => ({ headRef: "x", headRepo: "OWNER/Repo" }));
    assertEquals(same.calls(), 1, "a same-repo head (case-insensitive) is adoptable");
  });
});

// Issue #1223 review: concurrent first-time adopts of case variants resolve identity INSIDE the shared
// lowercase policy lock, so exactly one loop starts.
test("concurrent case-variant adopts start exactly one loop (#1223 review)", async () => {
  await withGithubOff(async () => {
    const f = adoptFixture(null);
    const upper = { repo: "Owner/Repo", number: 43, url: "https://github.com/Owner/Repo/pull/43", prKey: "Owner/Repo#43" };
    const results: any[] = await Promise.all([adoptUnmanagedPr(f.data, f.engine, f.parsed, undefined, async () => null), adoptUnmanagedPr(f.data, f.engine, upper, undefined, async () => null)]);
    assertEquals(f.calls(), 1, "one loop across case variants");
    assertEquals(f.stores.pull_requests.rows.length, 1);
    assertEquals(results.filter((r) => r.alreadyRunning === true).length, 1);
  });
});
