// Unit coverage for `pr.slice-branch` (issue #945): the per-slice deterministic `branch.create`,
// emitted as the FLAT dotted variable the c8ctl harness reads, derived from the ONE canonical
// `sliceBranchCreate`.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { AGENT_TASK_BRANCH_CREATE_VAR, sliceBranchCreate } from "../../app/repoEnvelope.ts";
import { strict as assert } from "node:assert";
import { makeHandler, PROBE_ATTEMPTS, PROBE_TIMEOUT_MS, probeSliceBranchAbsent, SLICE_BRANCH_ABSENT_VAR, sliceClaimsOf } from "./worker.ts";

const handler = makeHandler(async () => null);

async function run(task: unknown): Promise<Record<string, unknown>> {
  return (await handler({ variables: { task } } as any, {} as any)) ?? {};
}

test("slice-branch: stamps feat/<task.id> as the flat dotted branch.create (#945)", async () => {
  const out = await run({ id: "t1", prompt: "x" });
  assertEquals(out[AGENT_TASK_BRANCH_CREATE_VAR], "feat/t1");
  assertEquals(out[AGENT_TASK_BRANCH_CREATE_VAR], sliceBranchCreate("t1"));
});

test("slice-branch: distinct slices derive distinct branches (sibling isolation is per-instance) (#945)", async () => {
  const a = await run({ id: "t1" });
  const b = await run({ id: "t2" });
  assertEquals(a[AGENT_TASK_BRANCH_CREATE_VAR], "feat/t1");
  assertEquals(b[AGENT_TASK_BRANCH_CREATE_VAR], "feat/t2");
});

test("slice-branch: a missing/blank/implausible/non-string id emits nothing (#945)", async () => {
  for (const task of [undefined, null, "t1", [], {}, { id: "" }, { id: "  " }, { id: "bad..id" }, { id: 7 }]) {
    const out = await run(task);
    assertEquals(AGENT_TASK_BRANCH_CREATE_VAR in out, false, `no branch.create for ${JSON.stringify(task)}`);
  }
});

// Issue #1198: the slice-start absence marker — the "this run created the branch" ownership proof.
async function runWith(probe: (r: string, b: string, t: string, o: { timeoutMs?: number }) => Promise<string | null>, subjectKey: unknown) {
  return (await makeHandler(probe)({ variables: { task: { id: "t1" }, subjectKey } } as any, {} as any)) ?? {};
}

test("slice-branch (#1198): records the branch confirmed absent at slice start", async () => {
  const seen: string[] = [];
  const out = await runWith(async (r, b) => (seen.push(`${r} ${b}`), null), "owner/repo#7");
  assertEquals(out[SLICE_BRANCH_ABSENT_VAR], true);
  assertEquals(seen, ["owner/repo feat/t1"]);
});

for (const [name, probe, subjectKey] of [
  ["a leftover branch that already exists", async () => "abc123", "owner/repo#7"],
  ["a lookup failure", async () => { throw new Error("boom"); }, "owner/repo#7"],
  ["an unparseable subjectKey", async () => null, undefined],
] as const) {
  test(`slice-branch (#1198): ${name} records NOT absent (fail closed)`, async () => {
    const out = await runWith(probe, subjectKey);
    assertEquals(out[SLICE_BRANCH_ABSENT_VAR], false);
  });
}

test("slice-branch (#1198 review): a hanging probe is bounded, retried, and fails closed", async () => {
  let calls = 0;
  const seenTimeouts: Array<number | undefined> = [];
  const hang = (_r: string, _b: string, _t: string, o: { timeoutMs?: number }) => {
    calls++;
    seenTimeouts.push(o.timeoutMs);
    return new Promise<string | null>(() => {});
  };
  const started = Date.now();
  const absent = await probeSliceBranchAbsent("owner/repo#7", "feat/t1", hang, "", undefined, { timeoutMs: 20, attempts: 2 });
  assert.equal(absent, false);
  assert.equal(calls, 2);
  assert.deepEqual(seenTimeouts, [20, 20]);
  assert.ok(Date.now() - started < 5_000);
});

test("slice-branch (#1198 review): a retry after a timed-out attempt can still prove absence", async () => {
  let calls = 0;
  const flaky = () => (++calls === 1 ? new Promise<string | null>(() => {}) : Promise.resolve(null));
  assert.equal(await probeSliceBranchAbsent("owner/repo#7", "feat/t1", flaky, "", undefined, { timeoutMs: 20, attempts: 2 }), true);
  assert.equal(calls, 2);
});

test("slice-branch (#1198 review): the default probe budget is bounded", () => {
  assert.ok(PROBE_TIMEOUT_MS > 0 && PROBE_TIMEOUT_MS <= 60_000);
  // The total retry budget must fit well inside the default 60s job lock (no redelivery mid-probe).
  assert.ok(PROBE_TIMEOUT_MS * PROBE_ATTEMPTS < 60_000);
  assert.ok(PROBE_ATTEMPTS >= 2);
});

test("sliceClaimsOf: an epic slice claims every issue its brief closes, never the parent epic (issue #1795)", () => {
  const task = { id: "issue-8", prompt: "Deliver the full stated scope of #8. Closes #8. Also closes o/r#7 and fixes x/y#9." };
  assert.deepEqual(sliceClaimsOf({ task, repo: "o/r", issue: "o/r#7" }), [
    { repo: "o/r", issueNumber: 8, issue: "o/r#8" },
    { repo: "x/y", issueNumber: 9, issue: "x/y#9" },
  ]);
  assert.deepEqual(sliceClaimsOf({ task, repo: "o/r", issue: "o/r#7", claimIssue: true }), [], "a single-issue feature run already claimed its issue");
  assert.deepEqual(sliceClaimsOf({ task: { id: "t", prompt: "Part of #8" }, repo: "o/r" }), [], "no close, no claim");
});

test("a feature run (claimIssue) never records a plan-task process link (PR 1906 review)", async () => {
  const runs: string[] = [];
  const data = { source: () => ({ db: { run: (sql: string) => (runs.push(sql), Promise.resolve({})) } }) };
  await makeHandler(async () => null)(
    { processInstanceKey: "P1", variables: { task: { id: "issue-5" }, subjectKey: "o/r#5", claimIssue: true } } as any,
    { data } as any,
  );
  assert.deepEqual(runs, []);
  await makeHandler(async () => null)(
    { processInstanceKey: "P2", variables: { task: { id: "issue-5" }, subjectKey: "o/r#5" } } as any,
    { data } as any,
  );
  assert.equal(runs.length, 1);
});
