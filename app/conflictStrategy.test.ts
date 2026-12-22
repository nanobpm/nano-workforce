// Per-repo conflict strategy resolution (issue #1537).
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import {
  resolveKnownConflictStrategy,
  configuredConflictStrategy,
  parseConflictStrategySetting,
  renderConflictStrategyBrief,
  resolveConflictStrategy,
} from "./conflictStrategy.ts";
import { conflictStrategyVars } from "./prSubmit.ts";

const noLinear = { requiresLinearHistory: async () => false, env: {} };

test("a repo with no setting and no linear-history rule uses merge", async () => {
  assertEquals(await resolveConflictStrategy("acme/app", "main", noLinear), { strategy: "merge", source: "default" });
});

test("a repo whose base branch requires linear history uses rebase", async () => {
  const r = await resolveConflictStrategy("acme/app", "main", { requiresLinearHistory: async () => true, env: {} });
  assertEquals(r, { strategy: "rebase", source: "linear-history" });
});

test("camunda/camunda uses rebase (seed), case-insensitively, even with no detectable rule", async () => {
  assertEquals(await resolveConflictStrategy("camunda/camunda", "main", noLinear), { strategy: "rebase", source: "seed" });
  assertEquals((await resolveConflictStrategy("Camunda/Camunda", "main", noLinear)).strategy, "rebase");
});

test("the operator setting overrides the seed and detection", async () => {
  const env = { NANO_CONFLICT_STRATEGY: "camunda/camunda=merge; acme/app=rebase" };
  assertEquals(configuredConflictStrategy("camunda/camunda", env), { strategy: "merge", source: "setting" });
  const r = await resolveConflictStrategy("acme/app", "main", { requiresLinearHistory: async () => false, env });
  assertEquals(r, { strategy: "rebase", source: "setting" });
});

test("a failed or unknown detection falls back to merge; no base skips detection", async () => {
  const throwing = { requiresLinearHistory: async () => { throw new Error("boom"); }, env: {} };
  assertEquals((await resolveConflictStrategy("acme/app", "main", throwing)).strategy, "merge");
  assertEquals((await resolveConflictStrategy("acme/app", "main", { requiresLinearHistory: async () => null, env: {} })).strategy, "merge");
  let called = false;
  await resolveConflictStrategy("acme/app", null, { requiresLinearHistory: async () => { called = true; return true; }, env: {} });
  assert(!called, "no base branch → no detection read");
});

test("malformed setting entries are ignored", () => {
  const m = parseConflictStrategySetting("bad; a/b=squash; c/d=REBASE ;e=merge");
  assertEquals([...m.entries()], [["c/d", "rebase"]]);
});

test("the merge brief never force-pushes; the rebase brief rebases in place with lease", () => {
  const merge = renderConflictStrategyBrief("merge");
  assert(merge.includes("git fetch nano-base <base> && git merge FETCH_HEAD"));
  assert(!merge.includes("origin/<base>"));
  assert(merge.includes("gh pr view <n> --repo <repo>"));
  assert(merge.includes("update-branch"));
  assert(merge.includes("--ff-only"), "async update-branch must be confirmed + fast-forwarded");
  assert(merge.includes("pending local fixes"), "update-branch is reserved for a clean checkout");
  assert(merge.includes("Never force-push"));
  assert(!/git push --force/.test(merge), "merge path must not instruct a force-push");
  const rebase = renderConflictStrategyBrief("rebase");
  assert(rebase.includes("git fetch nano-base <base> && git rebase FETCH_HEAD"));
  assert(!rebase.includes("origin/<base>"));
  assert(rebase.includes("nano-base https://github.com/<repo>.git"));
  assert(rebase.includes("--force-with-lease"));
  assert(rebase.includes("never on a scratch branch or a detached HEAD"));
});

test("conflictStrategyVars seeds the strategy and its brief for the job variables", async () => {
  const v = await conflictStrategyVars("acme/app", "main", { requiresLinearHistory: async () => true, env: {} });
  assertEquals(v.conflictStrategy, "rebase");
  assertEquals(v.conflictStrategyBrief, renderConflictStrategyBrief("rebase"));
  const m = await conflictStrategyVars("acme/app", "main", { requiresLinearHistory: async () => false, env: {} });
  assertEquals(m.conflictStrategy, "merge");
});

test("resolveKnownConflictStrategy: unknown detection is null, never merge (#1537 review)", async () => {
  const env = {};
  assertEquals(await resolveKnownConflictStrategy("o/r", "main", { env, requiresLinearHistory: () => Promise.resolve(null) }), null);
  assertEquals(await resolveKnownConflictStrategy("o/r", "main", { env, requiresLinearHistory: () => Promise.reject(new Error("x")) }), null);
  assertEquals(await resolveKnownConflictStrategy("o/r", "main", { env, requiresLinearHistory: () => Promise.resolve(false) }), "merge");
  assertEquals(await resolveKnownConflictStrategy("o/r", "main", { env, requiresLinearHistory: () => Promise.resolve(true) }), "rebase");
});

test("both briefs tell the agent to renumber its own colliding migration, never a base one (#1909)", () => {
  for (const s of ["merge", "rebase"] as const) {
    const brief = renderConflictStrategyBrief(s);
    assert(brief.includes("renumber **this PR's own, not-yet-merged** migration"));
    assert(brief.includes("Never renumber a migration that is already on the base"));
  }
});
