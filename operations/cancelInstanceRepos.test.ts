// Issue #1189 review: the cancel door's write-access check resolves the repositories a run works on
// from its tracked metadata, and fails closed (undefined) when that lookup fails.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { runRepos } from "./cancelInstance.ts";

function fakeApp(vars: Record<string, unknown>, fail = false): AppApi {
  const engine = {
    async searchVariables({ name }: { name: string }) {
      if (fail) throw new Error("engine down");
      return name in vars ? [{ name, value: JSON.stringify(vars[name]) }] : [];
    },
  };
  return { engine } as unknown as AppApi;
}

const delivery = (row: Record<string, unknown> = {}) => ({ table: "delivery_graph_runs", row });

test("a delivery-graph root resolves every step's repository from its seeded nodeInputs", async () => {
  const app = fakeApp({ nodeInputs: { a: { lock: { repo: "acme/api" } }, b: { lock: { repo: null }, claim: { repo: "acme/web", targets: [{ repo: "acme/web" }, { repo: "acme/docs" }] } }, c: { lock: { repo: "acme/api" } } } });
  assert.deepEqual((await runRepos(app, "1", delivery()))?.sort(), ["acme/api", "acme/docs", "acme/web"]);
});

test("a repoless delivery-graph run is genuinely repository-free", async () => {
  assert.deepEqual(await runRepos(fakeApp({ nodeInputs: { a: { lock: { repo: null } } } }), "1", delivery()), []);
});

test("a delivery-graph run whose nodeInputs cannot be read fails closed", async () => {
  assert.equal(await runRepos(fakeApp({}), "1", delivery()), undefined);
  assert.equal(await runRepos(fakeApp({ nodeInputs: "garbage" }), "1", delivery()), undefined);
  assert.equal(await runRepos(fakeApp({}, true), "1", delivery()), undefined);
});

test("the run's repo variable, else the tracked row's repo, is used; a non-delivery run with none fails closed", async () => {
  assert.deepEqual(await runRepos(fakeApp({ repo: "acme/api" }), "1", null), ["acme/api"]);
  assert.deepEqual(await runRepos(fakeApp({}), "1", { table: "pull_requests", row: { pr_key: "acme/web#3" } }), ["acme/web"]);
  assert.equal(await runRepos(fakeApp({}), "1", { table: "pull_requests", row: {} }), undefined);
  assert.equal(await runRepos(fakeApp({ repo: "not a repo" }), "1", null), undefined);
});

test("issue #1189 review: a connector-only graph targeting an existing PR access-checks the PR's repository", async () => {
  const app = fakeApp({ nodeInputs: { a: { target: "converge-merge", payload: { pr: "https://github.com/acme/api/pull/7" } } } });
  assert.deepEqual(await runRepos(app, "1", delivery()), ["acme/api"]);
  const ref = fakeApp({ nodeInputs: { a: { target: "merge-main", payload: { pr: "acme/web#3" } } } });
  assert.deepEqual(await runRepos(ref, "1", delivery()), ["acme/web"]);
});

test("issue #1189 review: an unresolved converge target is a failed lookup, not a repository-free run", async () => {
  assert.equal(await runRepos(fakeApp({ nodeInputs: { a: { target: "converge", payload: { pr: "build.pr" } } } }), "1", delivery()), undefined);
  assert.equal(await runRepos(fakeApp({ nodeInputs: { a: { target: "converge-merge", payload: null } } }), "1", delivery()), undefined);
  // Another step's repository never covers an unresolved connector (it may target a different repo).
  const unrelated = fakeApp({ nodeInputs: { b: { lock: { repo: "acme/api" } }, a: { target: "converge-merge", payload: { pr: "b.pr" } } } });
  assert.equal(await runRepos(unrelated, "1", delivery()), undefined);
  // Covered by the connector's OWN seeded targetRepo (the producer's checkout repository).
  const covered = fakeApp({ nodeInputs: { b: { lock: { repo: "acme/api" } }, a: { target: "converge-merge", payload: { pr: "b.pr" }, targetRepo: "acme/web" } } });
  assert.deepEqual((await runRepos(covered, "1", delivery()))?.sort(), ["acme/api", "acme/web"]);
});

test("issue #1189 review: a whitespace-padded converge target is still classified and access-checked", async () => {
  assert.deepEqual(await runRepos(fakeApp({ nodeInputs: { a: { target: " converge ", payload: { pr: "acme/api#1" } } } }), "1", delivery()), ["acme/api"]);
  assert.equal(await runRepos(fakeApp({ nodeInputs: { a: { target: " converge ", payload: { pr: "b.pr" } } } }), "1", delivery()), undefined);
});

test("issue #1189 review: a node-local repo variable never short-circuits a delivery run's graph repositories", async () => {
  const app = fakeApp({ repo: "acme/api", nodeInputs: { a: { lock: { repo: "acme/api" } }, b: { lock: { repo: "acme/web" } } } });
  assert.deepEqual((await runRepos(app, "1", delivery({ repo: "acme/api" })))?.sort(), ["acme/api", "acme/web"]);
  // An unreadable graph fails closed even when a scalar repo variable is present.
  assert.equal(await runRepos(fakeApp({ repo: "acme/api" }), "1", delivery()), undefined);
});

test("issue #1940: an implicit agent converge/merge enrollment with no checkout repository fails closed", async () => {
  const pinned = fakeApp({ nodeInputs: { a: { lock: { repo: "acme/api" }, enrollment: { target: "converge", dedupeKey: "k", runKey: "r" } } } });
  assert.deepEqual(await runRepos(pinned, "1", delivery()), ["acme/api"]);
  const unpinned = fakeApp({ nodeInputs: { a: { lock: { repo: null }, enrollment: { target: "converge-merge", dedupeKey: "k", runKey: "r" } } } });
  assert.equal(await runRepos(unpinned, "1", delivery()), undefined);
});
