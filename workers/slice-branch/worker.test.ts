// Unit coverage for `pr.slice-branch` (issue #945): the per-slice deterministic `branch.create`,
// emitted as the FLAT dotted variable the c8ctl harness reads, derived from the ONE canonical
// `sliceBranchCreate`.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { AGENT_TASK_BRANCH_CREATE_VAR, sliceBranchCreate } from "../../app/repoEnvelope.ts";
import { makeHandler, SLICE_BRANCH_ABSENT_VAR } from "./worker.ts";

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
async function runWith(probe: (r: string, b: string, t: string) => Promise<string | null>, subjectKey: unknown) {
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
