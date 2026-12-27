// Issue #1367: the merge loop's dependency pre-check skips the wait only when nothing is pending,
// and fails closed (waits) on any doubt.
import { test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { checkDependencies, type DepsCheckDeps } from "./worker.ts";

function fakeData(rows: Record<string, unknown>[]): DataLayer {
  const data = {
    table: () => ({
      find: (q: Record<string, unknown>) => Promise.resolve(rows.filter((r) => r.pr_key === q.pr_key)),
    }),
  };
  // biome-ignore lint/plugin: minimal DataLayer test double
  return data as unknown as DataLayer;
}

const ROW = { pr_key: "o/r#1", status: "waiting_deps", process_key: "42" };
const deps = (pending: string | null, reacquire = true): DepsCheckDeps => ({
  firstPending: () => Promise.resolve(pending),
  reacquire: () => Promise.resolve(reacquire),
});

test("no recorded dependency → no wait", async () => {
  assertEquals(await checkDependencies(fakeData([ROW]), "o/r#1", "42", "", deps(null)), { depsPending: false, depsBlockedOn: null });
});

test("a pending dependency → wait, naming it", async () => {
  assertEquals(await checkDependencies(fakeData([ROW]), "o/r#1", "42", "", deps("o/r#7")), { depsPending: true, depsBlockedOn: "o/r#7" });
});

test("fails closed: absent row, foreign owner, or a parked hold not yet back → wait", async () => {
  assertEquals((await checkDependencies(fakeData([]), "o/r#1", "42", "", deps(null))).depsPending, true);
  assertEquals((await checkDependencies(fakeData([ROW]), "o/r#1", "43", "", deps(null))).depsPending, true);
  assertEquals((await checkDependencies(fakeData([ROW]), "o/r#1", "42", "", deps(null, false))).depsPending, true);
});

test("fails closed when the dependency read rejects (#1745 review)", async () => {
  const rejecting: DepsCheckDeps = { firstPending: () => Promise.reject(new Error("GitHub 502")), reacquire: () => Promise.resolve(true) };
  assertEquals(await checkDependencies(fakeData([ROW]), "o/r#1", "42", "", rejecting), { depsPending: true, depsBlockedOn: null });
});

test("fails closed until finalize's waiting_deps handoff write lands (#1745 review)", async () => {
  for (const status of ["converged", "converging", "waiting_merge"]) {
    assertEquals((await checkDependencies(fakeData([{ ...ROW, status }]), "o/r#1", "42", "", deps(null))).depsPending, true, status);
  }
});

test("fails closed on an unproven owner: null/blank row owner or blank job key (#1745 review)", async () => {
  for (const process_key of [null, "", "  "]) {
    assertEquals((await checkDependencies(fakeData([{ ...ROW, process_key }]), "o/r#1", "42", "", deps(null))).depsPending, true, String(process_key));
  }
  assertEquals((await checkDependencies(fakeData([ROW]), "o/r#1", "", "", deps(null))).depsPending, true);
});
