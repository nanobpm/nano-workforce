// Issue #1189 review: run attribution keys — delivery run keys are opaque and case-sensitive, GitHub
// references are case-insensitive — and a PR's attribution follows its live stage instance.
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { operatorSubjectOf } from "./identity.ts";
import { bindSubmitterProcess, declaredSubmitterOf, withDeclaredAgent, enrollmentRepoRefusal, ownerlessOwnership, persistSubmitterBeforeLaunch, rebindSubmitter, recordSubmitter, recordedOwnership, stagedRun, submitterOf } from "./identity.ts";

function fakeData(): DataLayer {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../db/migrations/292_run_submitters.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../db/migrations/293_run_submitters_authorized_repos.sql", import.meta.url), "utf8"));
  // Issue #2024: 298's run_submitters column (its other DDL targets tables this fake does not model).
  const m298 = readFileSync(new URL("../db/migrations/298_declared_agent.sql", import.meta.url), "utf8");
  for (const stmt of m298.split("\n").filter((l) => l.startsWith("ALTER TABLE run_submitters"))) db.exec(stmt);
  const layer = {
    source: () => ({
      db: {
        run: (sql: string, params: unknown[]) => db.prepare(sql).run(...(params as never[])),
        all: (sql: string, params: unknown[]) => db.prepare(sql).all(...(params as never[])),
      },
    }),
  };
  return layer as unknown as DataLayer;
}

const owner = (who: string) => ({ submittedBy: who, escalationAssignee: who, escalationCandidateGroup: "operators" });

test("delivery run keys differing only in case keep separate attribution rows", async () => {
  const data = fakeData();
  await recordSubmitter(data, { kind: "delivery", subjectKey: "Release-A", processKey: "1" }, owner("alice"));
  await recordSubmitter(data, { kind: "delivery", subjectKey: "release-a", processKey: "2" }, owner("bob"));
  assertEquals(submitterOf(data, { kind: "delivery", subjectKey: "Release-A", processKey: "1" }), "alice");
  assertEquals(submitterOf(data, { kind: "delivery", subjectKey: "release-a", processKey: "2" }), "bob");
});

test("GitHub references are still case-insensitive", async () => {
  const data = fakeData();
  await recordSubmitter(data, { kind: "pr", subjectKey: "Acme/Api#3", processKey: "1" }, owner("alice"));
  assertEquals(submitterOf(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "1" }), "alice");
});

test("a PR's attribution follows its merge-stage successor instance", async () => {
  const data = fakeData();
  await recordSubmitter(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "1" }, owner("alice"));
  await rebindSubmitter(data, { kind: "pr", subjectKey: "acme/api#3" }, "2");
  assertEquals(submitterOf(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "2" }), "alice");
  assertEquals(submitterOf(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "1" }), null);
  assertEquals(recordedOwnership(data, { kind: "pr", subjectKey: "acme/api#3" }, "acme/api").escalationAssignee, "alice");
});

test("issue #1189 review: a rebind scoped to the expected predecessor never re-points a stale launch's row", async () => {
  const data = fakeData();
  await recordSubmitter(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "old" }, owner("alice"));
  await rebindSubmitter(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "pred" }, "succ");
  assertEquals(submitterOf(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "succ" }), null);
  // The scoped handoff lookup reads a different launch's row as unknown → unassigned.
  assertEquals(recordedOwnership(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "pred" }, "acme/api").escalationAssignee, null);
  await rebindSubmitter(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "old" }, "succ");
  assertEquals(submitterOf(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "succ" }), "alice");
});

test("issue #1189 review: a fresh ownerless enrollment clears the previous launch's submitter", async () => {
  const data = fakeData();
  await recordSubmitter(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "1" }, owner("alice"));
  await recordSubmitter(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "2" }, ownerlessOwnership("acme/api"));
  assertEquals(submitterOf(data, { kind: "pr", subjectKey: "acme/api#3" }), null);
  assertEquals(recordedOwnership(data, { kind: "pr", subjectKey: "acme/api#3" }, "acme/api").escalationAssignee, null);
});

test("issue #1189 review: staging a proposal never overwrites a live delivery run whose key looks staged", async () => {
  const data = fakeData();
  const digest = "abc123";
  // A caller-chosen run key that equals the old in-kind staged namespace.
  const live = { kind: "delivery" as const, subjectKey: `staged:${digest}`, processKey: "7" };
  await recordSubmitter(data, live, owner("alice"));
  await recordSubmitter(data, stagedRun(digest, 1), owner("mallory"));
  assertEquals(submitterOf(data, live), "alice");
  assertEquals(recordedOwnership(data, stagedRun(digest, 1), null).submittedBy, "mallory");
});

test("issue #1189 review: staged ownership is bound to the stage revision — a re-stage never inherits it", async () => {
  const data = fakeData();
  await recordSubmitter(data, stagedRun("abc123", 4), owner("alice"));
  // The same digest re-staged (any door) takes a newer seq: nothing recorded there, so it is ownerless.
  const restaged = recordedOwnership(data, stagedRun("abc123", 5), "acme/api");
  assertEquals(restaged.submittedBy, null);
  assertEquals(restaged.escalationAssignee, null);
  assertEquals(recordedOwnership(data, stagedRun("abc123", 4), null).submittedBy, "alice");
});

test("issue #1940: attribution persisted before launch survives a crash before the instance key is bound", async () => {
  const data = fakeData();
  await persistSubmitterBeforeLaunch(data, { kind: "feature", subjectKey: "acme/api#9" }, { ...owner("alice"), authorizedRepos: ["acme/api"] }, "acme/api");
  // No key bound yet (crash after launch): an already-active retry against the live instance still reads it.
  assertEquals(submitterOf(data, { kind: "feature", subjectKey: "acme/api#9", processKey: "42" }), "alice");
  await bindSubmitterProcess(data, { kind: "feature", subjectKey: "acme/api#9" }, "42");
  assertEquals(submitterOf(data, { kind: "feature", subjectKey: "acme/api#9", processKey: "42" }), "alice");
  assertEquals(recordedOwnership(data, { kind: "feature", subjectKey: "acme/api#9" }, "acme/api").authorizedRepos, ["acme/api"]);
});

test("issue #1940: an internal launch without ownership clears a previous submitter before launch", async () => {
  const data = fakeData();
  await recordSubmitter(data, { kind: "epic", subjectKey: "acme/api#9", processKey: "1" }, owner("alice"));
  await persistSubmitterBeforeLaunch(data, { kind: "epic", subjectKey: "acme/api#9" }, undefined, "acme/api");
  assertEquals(submitterOf(data, { kind: "epic", subjectKey: "acme/api#9" }), null);
  assertEquals(recordedOwnership(data, { kind: "epic", subjectKey: "acme/api#9" }, "acme/api").escalationAssignee, null);
});

test("issue #1940: binding never claims a newer launch's already-bound row", async () => {
  const data = fakeData();
  await persistSubmitterBeforeLaunch(data, { kind: "feature", subjectKey: "acme/api#9" }, owner("alice"), "acme/api");
  await bindSubmitterProcess(data, { kind: "feature", subjectKey: "acme/api#9" }, "new");
  await bindSubmitterProcess(data, { kind: "feature", subjectKey: "acme/api#9" }, "stale");
  assertEquals(submitterOf(data, { kind: "feature", subjectKey: "acme/api#9", processKey: "new" }), "alice");
});

test("issue #1940: enrollment authorization — scope enforced for users, fail closed without scope, unchanged with auth off", () => {
  const scoped = { ...owner("alice"), authorizedRepos: ["Acme/Api"] };
  assertEquals(enrollmentRepoRefusal(scoped, "acme/api#3", "acme/api"), null);
  assertEquals(typeof enrollmentRepoRefusal(scoped, "evil/x#3", "evil/x"), "string");
  assertEquals(typeof enrollmentRepoRefusal(owner("alice"), "acme/api#3", "acme/api"), "string");
  assertEquals(enrollmentRepoRefusal(ownerlessOwnership("acme/api"), "evil/x#3", "evil/x"), null);
  assertEquals(enrollmentRepoRefusal({ submittedBy: "nwf-worker", escalationAssignee: null, escalationCandidateGroup: "operators" }, "evil/x#3", "evil/x"), null);
  assertEquals(enrollmentRepoRefusal(null, "evil/x#3", "evil/x"), null);
  // A recorded dispatch scope binds even when the staged revision carried no escalation assignee.
  const unassigned = { ...ownerlessOwnership("acme/api"), authorizedRepos: ["acme/api"] };
  assertEquals(typeof enrollmentRepoRefusal(unassigned, "evil/x#3", "evil/x"), "string");
  assertEquals(enrollmentRepoRefusal(unassigned, "acme/api#3", "acme/api"), null);
});

test("issue #1940 review: a machine dispatch of a user-staged revision keeps the assignee AND the exemption", async () => {
  const data = fakeData();
  const ownership = { ...owner("alice"), authorizedRepos: null, repoScopeExempt: true };
  await persistSubmitterBeforeLaunch(data, { kind: "delivery", subjectKey: "run-1" }, ownership, "acme/api");
  const read = recordedOwnership(data, { kind: "delivery", subjectKey: "run-1" }, "acme/api");
  assertEquals(read.escalationAssignee, "alice");
  assertEquals(read.repoScopeExempt, true);
  assertEquals(enrollmentRepoRefusal(read, "acme/api#3", "acme/api"), null);
  // Without the exemption the same assignee with no scope fails closed.
  assertEquals(typeof enrollmentRepoRefusal({ ...read, repoScopeExempt: false }, "acme/api#3", "acme/api"), "string");
});

test("issue #2024: the declared agent is stored beside the submitter and cleared by a fresh ownerless launch", async () => {
  const data = fakeData();
  const run = { kind: "pr" as const, subjectKey: "acme/api#3", processKey: "1" };
  await recordSubmitter(data, run, withDeclaredAgent(owner("alice"), "nano-coder:a"));
  assertEquals(submitterOf(data, run), "alice");
  assertEquals(declaredSubmitterOf(data, run), "nano-coder:a");
  await recordSubmitter(data, { ...run, processKey: "2" }, ownerlessOwnership("acme/api"));
  assertEquals(declaredSubmitterOf(data, { kind: "pr", subjectKey: "acme/api#3" }), null);
});

test("operatorSubjectOf picks the tracked aggregate's OWN key by table (issue #2024)", () => {
  // A feature row also carries the PR it produced: the cancel is the feature's, not the PR's.
  assertEquals(operatorSubjectOf("feature_runs", { feature_key: "o/r#7", pr_key: "o/r#9" }, "PI-1"), { kind: "feature_runs", key: "o/r#7" });
  assertEquals(operatorSubjectOf("pull_requests", { pr_key: "o/r#9" }, "PI-1"), { kind: "pull_requests", key: "o/r#9" });
  assertEquals(operatorSubjectOf("delivery_graph_runs", { run_key: "o/r#1" }, "PI-1"), { kind: "delivery_graph_runs", key: "o/r#1" });
  assertEquals(operatorSubjectOf("plans", { plan_key: "o/r#3" }, "PI-1"), { kind: "plans", key: "o/r#3" });
  // No tracked record, or one with no own-key column: the bare engine instance.
  assertEquals(operatorSubjectOf(undefined, undefined, "PI-1"), { kind: "instance", key: "PI-1" });
  assertEquals(operatorSubjectOf("triage_runs", { pr_key: "o/r#9" }, "PI-1"), { kind: "instance", key: "PI-1" });
});
