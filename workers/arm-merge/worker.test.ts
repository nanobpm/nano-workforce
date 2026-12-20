// Issue #1034: re-arming the merge poller ends any open review wait, so /status stops deriving
// `waiting_review(<sha7>)` once a clean review lands even if CI stays pending (no new merge row).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { reviewWaitReason } from "../../app/reviewWait.ts";
import handler from "./worker.ts";

function fakeApp(merges: Record<string, unknown>[]) {
  const stores: Record<string, Record<string, unknown>[]> = {
    pull_requests: [{ pr_key: "o/r#1", status: "merging" }],
    merges,
  };
  const app = {
    data: {
      // Raw-SQL surface `endOpenMergeAuditWait` uses (read + compare-and-set insert on the newest id);
      // the CAS itself is validated against real SQLite in app/reviewWaitAudit.test.ts.
      open() {
        return {
          query: (_sql: string, p: unknown[]) => Promise.resolve(merges.filter((r) => r.pr_key === p[0])),
          exec: (sql: string, p: unknown[]) => {
            if (sql.startsWith('UPDATE "pull_requests"')) {
              // The owner-fenced status write: `[now, prKey, jobKey?]`.
              const row = stores.pull_requests.find((r) => r.pr_key === p[1]);
              const owner = String(row?.process_key ?? "").trim();
              if (!row || (p.length > 2 && owner !== "" && owner !== p[2])) return Promise.resolve({ changed: 0 });
              Object.assign(row, { status: "waiting_merge", updated_at: p[0] });
              return Promise.resolve({ changed: 1 });
            }
            const [pr_key, outcome, method, detail, at, , expected] = p;
            const newest = Math.max(0, ...merges.filter((r) => r.pr_key === pr_key).map((r) => Number(r.id)));
            if (newest !== expected) return Promise.resolve({ changed: 0 });
            merges.push({ id: merges.length + 1, pr_key, outcome, method, detail, at });
            return Promise.resolve({ changed: 1 });
          },
        };
      },
      table(name: string, key: string) {
        const store = (stores[name] ??= []);
        return {
          find: (q: any) =>
            Promise.resolve(store.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
          insert: (row: any) => {
            store.push({ id: store.length + 1, ...row });
            return Promise.resolve(store.length);
          },
          update: (k: any, patch: any) => {
            const row = store.find((r) => r[key] === k);
            if (row) Object.assign(row, patch);
            return Promise.resolve(row);
          },
        };
      },
    },
  } as any;
  return { app, stores };
}

const rowsOf = (s: Record<string, unknown>[]) =>
  s.map((r) => ({ id: Number(r.id), outcome: String(r.outcome), detail: (r.detail as string) ?? null }));

test("arm-merge closes an open review wait so the derived waitReason clears", async () => {
  const { app, stores } = fakeApp([
    { id: 1, pr_key: "o/r#1", outcome: "review-pending", detail: "x [head 51c424c0000000]" },
    { id: 2, pr_key: "o/r#1", outcome: "review-requested", detail: "requested" },
  ]);
  assertEquals(reviewWaitReason(rowsOf(stores.merges)), "waiting_review(51c424c)");
  await handler({ variables: { prKey: "o/r#1" } } as any, app);
  assertEquals(stores.pull_requests[0].status, "waiting_merge");
  assertEquals(stores.merges.length, 3);
  assertEquals(stores.merges[2].outcome, "review-wait-ended");
  assertEquals(reviewWaitReason(rowsOf(stores.merges)), null);
});

test("arm-merge writes no audit row when no review wait is open", async () => {
  const { app, stores } = fakeApp([{ id: 1, pr_key: "o/r#1", outcome: "blocked", detail: "" }]);
  await handler({ variables: { prKey: "o/r#1" } } as any, app);
  assertEquals(stores.merges.length, 1);
  const empty = fakeApp([]);
  await handler({ variables: { prKey: "o/r#1" } } as any, empty.app);
  assertEquals(empty.stores.merges.length, 0);
});

test("arm-merge with a null prKey fails the job by name and arms nothing (issue #1369)", async () => {
  const { app, stores } = fakeApp([]);
  await (await import("node:assert/strict")).rejects(
    handler({ variables: { prKey: null } } as any, app),
    /pr\.arm-merge: required variable `prKey` missing/,
  );
  assertEquals(stores.pull_requests[0].status, "merging");
});

test("arm-merge from a superseded run never re-stages the replacement run's PR (PR #1673 review)", async () => {
  const { app, stores } = fakeApp([]);
  Object.assign(stores.pull_requests[0], { process_key: "run-2", status: "reviewing" });
  await handler({ processInstanceKey: "run-1", variables: { prKey: "o/r#1" } } as any, app);
  assertEquals(stores.pull_requests[0].status, "reviewing");
  await handler({ processInstanceKey: "run-2", variables: { prKey: "o/r#1" } } as any, app);
  assertEquals(stores.pull_requests[0].status, "waiting_merge");
});

// PR #1673 review: a superseded job neither ends the replacement's review wait nor re-stages its row.
test("arm-merge from a superseded run touches neither the audit trail nor the status", async () => {
  const { app, stores } = fakeApp([{ id: 1, pr_key: "o/r#1", outcome: "review-requested", detail: "requested" }]);
  stores.pull_requests[0].process_key = "999";
  await handler({ processInstanceKey: "111", variables: { prKey: "o/r#1" } } as any, app);
  assertEquals(stores.merges.length, 1);
  assertEquals(stores.pull_requests[0].status, "merging");
});
