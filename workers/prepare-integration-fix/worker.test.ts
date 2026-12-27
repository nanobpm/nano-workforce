import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import { makeHandler, type PrepareDeps } from "./worker.ts";

const SHA = "a".repeat(40);
const head = { headRef: "feat/t1", headSha: SHA, baseRef: "epic/x", headRepo: "o/r", headDefaultBranch: "main" };

async function run(vars: Record<string, unknown>, deps: Partial<PrepareDeps> = {}) {
  const handler = makeHandler({ prHead: async () => head, branchHead: async () => SHA, defaultBranch: async () => "main", ...deps });
  const out: any = await handler({
    variables: { trialFixRepo: "o/r", trialFixClass: "build-order", trialFixTarget: "o/r#1", baseBranch: "epic/x", ...vars },
  } as any, { log: noopLog() } as any);
  return out;
}

test("an owning PR resolves to its head branch, checked out and pushed in place", async () => {
  const out = await run({ trialFixFindings: "tsc runs before codegen" });
  assertEquals([out.trialFixReady, out.trialFixBranch, out.trialFixHeadBefore], [true, "feat/t1", SHA]);
  const env = out["io.nanobpm.agentTask"];
  assertEquals([env.repository.ref, env.repository.baseRef, env.branch.create], ["feat/t1", "epic/x", "feat/t1"]);
  assertEquals(out.trialFixBrief.includes("tsc runs before codegen"), true);
});

test("the epic base resolves to the epic branch", async () => {
  const out = await run({ trialFixTarget: "epic-base" });
  const env = out["io.nanobpm.agentTask"];
  assertEquals([out.trialFixBranch, env.repository.ref, env.repository.baseRef, env.branch.create], ["epic/x", "epic/x", "main", "epic/x"]);
});

for (const [name, vars, deps] of [
  ["a shared base branch", { trialFixTarget: "epic-base", baseBranch: "main" }, {}],
  ["an epic base that is the repo default", { trialFixTarget: "epic-base", baseBranch: "epic/main" }, { defaultBranch: async () => "epic/main" }],
  ["an epic base whose repo default is unreadable", { trialFixTarget: "epic-base" }, { defaultBranch: async () => null }],
  ["a fork PR", {}, { prHead: async () => ({ ...head, headRepo: "fork/r" }) }],
  ["a PR whose head repo default is unreadable", {}, { prHead: async () => ({ ...head, headDefaultBranch: null }) }],
  ["a PR whose head repo default is blank", {}, { prHead: async () => ({ ...head, headDefaultBranch: " " }) }],
  ["a PR opened from the default branch", {}, { prHead: async () => ({ ...head, headRef: "main" }) }],
  ["a missing branch", {}, { branchHead: async () => null }],
  ["an unreadable PR", {}, { prHead: async () => { throw new Error("HTTP 502"); } }],
] as [string, Record<string, unknown>, Partial<PrepareDeps>][]) {
  test(`${name} is refused with a reason and no envelope`, async () => {
    const out = await run(vars, deps);
    assertEquals(out.trialFixReady, false);
    assertEquals(typeof out.trialFixRefusal, "string");
    assertEquals("io.nanobpm.agentTask" in out, false);
  });
}
