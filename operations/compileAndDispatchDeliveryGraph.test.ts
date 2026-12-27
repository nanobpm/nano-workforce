// Integration coverage for POST /app/api/actions/delivery-graph/compile-and-dispatch → operationId
// `compileAndDispatchDeliveryGraph` (issue #1061) — the OPERATOR-ONLY one-call compile + stage +
// dispatch. Drives the REAL door through `bootTestApp`'s api driver against the WASM engine: a ready
// graph is staged AND dispatched in one call (preview + dispatch result returned); a not-ready graph
// dispatches nothing; a dispatch-side refusal leaves the proposal staged. The non-operator refusal
// (it is off the agent MCP surface and an operator-audience CLI command) is pinned at the spec level
// in `app/mcpExclusions.test.ts` / `app/cliExtension.test.ts`.
import type { Caller } from "@nanobpm/urban/runtime";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AppApi } from "@nanobpm/urban";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import { compileAndStageDeliveryGraph } from "../app/deliveryGraphStage.ts";
import { noopLog } from "../test/log.ts";
import { deliveryGraphRepoScope, dispatchStagedProposal, routingRepository, unresolvedRepoRefusal } from "./dispatchDeliveryGraph.ts";
import { RepoAccessChecker, recordedOwnership, stagedRun, submitterUpsert } from "../app/identity.ts";
import type { DeliveryGraph } from "../nano-generated/api-io.d.ts";
import { deliveryGraphProposals } from "../app/deliveryGraphProposals.ts";
import { deliveryGraphRuns } from "../app/deliveryGraphRun.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const GITHUB_ENV: Record<string, string> = { NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "" };

const HUMAN_ONLY = {
  name: "manual gate",
  nodes: [{ id: "ack", kind: "human", human: { prompt: "click done when the release is out" } }],
};

interface Result {
  dispatched: boolean;
  compile: { status?: string; digest?: string; ok?: boolean; errors?: unknown[]; preview?: { humanNodes?: unknown[]; sideEffects?: unknown[] } };
  dispatch?: { ok: boolean; status?: string; error?: string };
}

describe("compileAndDispatchDeliveryGraph — operator one-call compile + dispatch", () => {
  const dirs: string[] = [];
  const apps: TestApp[] = [];
  after(async () => {
    for (const app of apps) await app.stop?.();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const boot = async (): Promise<TestApp> => {
    const d = testTmpDir("nwf-compile-dispatch-");
    dirs.push(d);
    const app = await bootPreMigrated(APP_ROOT, { env: { ...GITHUB_ENV, NANO_APP_DB_URL: `file:${join(d, "app.db")}` } });
    apps.push(app);
    return app;
  };

  test("a ready graph is compiled, staged and dispatched in one call — preview + dispatch result returned", async () => {
    const app = await boot();
    assert.ok(app.api);
    const res = await app.api.call<Result>("compileAndDispatchDeliveryGraph", { body: { graph: HUMAN_ONLY, dispatch: { repoless: true } } });
    assert.equal(res.status, 202);
    assert.equal(res.body.dispatched, true);
    assert.equal(res.body.compile.status, "ready");
    assert.equal(res.body.compile.preview?.humanNodes?.length, 1);
    assert.ok(Array.isArray(res.body.compile.preview?.sideEffects));
    assert.equal(res.body.dispatch?.ok, true);
    assert.equal(res.body.dispatch?.status, "running");
    await app.settle();
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
    const digest = res.body.compile.digest ?? "";
    assert.equal((await deliveryGraphProposals(app.db).get(digest))?.status, "dispatched");
  });

  test("a not-ready graph (fails compile) dispatches NOTHING and stages nothing", async () => {
    const app = await boot();
    assert.ok(app.api);
    const broken = { ...HUMAN_ONLY, edges: [{ from: "ack", to: "ghost" }] };
    const res = await app.api.call<Result>("compileAndDispatchDeliveryGraph", { body: { graph: broken, dispatch: { repoless: true } } });
    assert.equal(res.status, 400);
    assert.equal(res.body.dispatched, false);
    assert.equal(res.body.compile.ok, false);
    assert.ok((res.body.compile.errors ?? []).length > 0);
    assert.equal(res.body.dispatch, undefined);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).all()).length, 0);
  });

  test("a dispatch-side refusal (repoless + repository) is a 400, launches nothing, and leaves the proposal staged", async () => {
    const app = await boot();
    assert.ok(app.api);
    const res = await app.api.call<Result>("compileAndDispatchDeliveryGraph", {
      body: { graph: HUMAN_ONLY, dispatch: { repoless: true, repository: "o/r", baseBranch: "main" } },
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.dispatched, false);
    assert.equal(res.body.compile.status, "ready");
    assert.equal(res.body.dispatch?.ok, false);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(res.body.compile.digest ?? ""))?.status, "staged");
  });

  for (const partial of [{ repository: "o/r" }, { baseBranch: "main" }]) {
    test(`an incomplete repository/baseBranch pair (${Object.keys(partial)[0]} only) is a 400 and launches nothing`, async () => {
      const app = await boot();
      assert.ok(app.api);
      const res = await app.api.call<Result>("compileAndDispatchDeliveryGraph", { body: { graph: HUMAN_ONLY, dispatch: partial } });
      assert.equal(res.status, 400);
      assert.equal(res.body.dispatched, false);
      assert.match(res.body.dispatch?.error ?? "", /together/);
      assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    });
  }

  test("a same-digest re-stage of a DIFFERENT graph between stage and dispatch is refused (409) before launch", async () => {
    const app = await boot();
    // Interleaving, deterministically: the caller staged graph A; a concurrent stage then replaced the
    // digest row with B (here: same logical graph, different raw JSON). Dispatch pinned to A must refuse.
    const a = JSON.stringify(HUMAN_ONLY);
    const reordered = { nodes: HUMAN_ONLY.nodes, name: HUMAN_ONLY.name };
    const staged = await compileAndStageDeliveryGraph(app.db, reordered, JSON.stringify(reordered), "http://localhost");
    assert.ok(staged.ok);
    const edge = { data: app.db, log: noopLog() } as unknown as AppApi;
    const res = await dispatchStagedProposal(edge, { digest: staged.digest, repoless: true }, a);
    assert.equal(res.status, 409);
    assert.equal(res.body.ok, false);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.digest))?.status, "staged");
  });

  test("issue #1189 review: a user without write access to EVERY effective repository (run-level + per-node) is refused (403) before anything launches", async () => {
    const app = await boot();
    const graph = {
      name: "cross-repo",
      nodes: [
        { id: "a", kind: "agent", agent: { land: "none", jobType: "senior:demo", prompt: "implement", repository: "acme/one" } },
        { id: "b", kind: "agent", agent: { land: "none", jobType: "senior:demo", prompt: "implement" } },
      ],
      edges: [{ from: "a", to: "b" }],
    };
    const staged = await compileAndStageDeliveryGraph(app.db, graph, JSON.stringify(graph), "http://localhost");
    assert.ok(staged.ok);
    const checked: string[] = [];
    const checker = new RepoAccessChecker({
      reader: (repo) => {
        checked.push(repo);
        return Promise.resolve(repo === "acme/one" ? "read" : "write");
      },
    });
    const alice = { kind: "user" as const, username: "alice", login: "alice", roles: ["operator"], groups: [], claims: {} };
    const edge = { data: app.db, log: noopLog() } as unknown as AppApi;
    const res = await dispatchStagedProposal(edge, { digest: staged.digest, repository: "acme/two", baseBranch: "main" }, undefined, alice, checker);
    assert.equal(res.status, 403);
    assert.equal(res.body.ok, false);
    assert.deepEqual(checked.sort(), ["acme/one", "acme/two"]);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.digest))?.status, "staged");
  });

  test("issue #1189 review: a connector-only graph's literal PR target repository is write-access checked (403) before launch", async () => {
    const app = await boot();
    const graph = {
      name: "land existing pr",
      nodes: [{ id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "acme/locked#7" }, dedupeKey: "land-7" } }],
    };
    const staged = await compileAndStageDeliveryGraph(app.db, graph, JSON.stringify(graph), "http://localhost");
    assert.ok(staged.ok);
    const checked: string[] = [];
    const checker = new RepoAccessChecker({
      reader: (repo) => {
        checked.push(repo);
        return Promise.resolve("read");
      },
    });
    const alice = { kind: "user" as const, username: "alice", login: "alice", roles: ["operator"], groups: [], claims: {} };
    const edge = { data: app.db, log: noopLog() } as unknown as AppApi;
    const res = await dispatchStagedProposal(edge, { digest: staged.digest, repoless: true }, undefined, alice, checker);
    assert.equal(res.status, 403);
    assert.deepEqual(checked, ["acme/locked"]);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.digest))?.status, "staged");
  });

  test("issue #1189 review: an unresolvable late-bound converge PR is refused only for a user whose access is checked", async () => {
    const app = await boot();
    const graph = {
      name: "human hands over a pr",
      nodes: [
        { id: "pick", kind: "human", human: { prompt: "paste the PR to land" }, emits: [{ name: "pr", type: "pr" }] },
        { id: "land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "pick.pr" }, dedupeKey: "land" } },
      ],
      edges: [{ from: "pick.pr", to: "land" }],
    };
    const staged = await compileAndStageDeliveryGraph(app.db, graph, JSON.stringify(graph), "http://localhost");
    assert.ok(staged.ok, JSON.stringify(staged));
    const edge = { data: app.db, log: noopLog() } as unknown as AppApi;
    const alice = { kind: "user" as const, username: "alice", login: "alice", roles: ["operator"], groups: [], claims: {} };
    const refused = await dispatchStagedProposal(edge, { digest: staged.digest, repoless: true }, undefined, alice);
    assert.equal(refused.status, 400);
    // Auth off: admission passes and the dispatch reaches the launch (stubbed to stop there).
    const launching = {
      data: app.db,
      log: noopLog(),
      engine: {
        deployResources: () => Promise.reject(new Error("launch reached")),
      },
    } as unknown as AppApi;
    for (const caller of [undefined, { kind: "anonymous" as const, roles: [], groups: [], claims: {} }]) {
      await assert.rejects(dispatchStagedProposal(launching, { digest: staged.digest, repoless: true }, undefined, caller as never), /launch reached/);
    }
  });

  test("issue #1189 review: a staging attribution commits atomically with the revision (dispatchable ⇒ attributed)", async () => {
    const app = await boot();
    const staged = await compileAndStageDeliveryGraph(app.db, HUMAN_ONLY, JSON.stringify(HUMAN_ONLY), "http://localhost", (t, digest, seq) => {
      const { sql, params } = submitterUpsert(stagedRun(digest, seq), { submittedBy: "alice", escalationAssignee: "alice", escalationCandidateGroup: null });
      return t.exec(sql, params);
    });
    assert.ok(staged.ok);
    const owner = recordedOwnership(app.db, stagedRun(staged.digest, staged.stageSeq), null);
    assert.equal(owner.submittedBy, "alice");
    assert.equal(owner.escalationAssignee, "alice");
  });
});

test("issue #1189 ruling: deliveryGraphRepoScope lists every repository per node kind, admitted per auth mode", () => {
  const agent = (id: string, prompt: string, repository?: string) => ({ id, kind: "agent", agent: { jobType: "senior:feature", prompt, ...(repository ? { repository } : {}) } });
  const connector = (id: string, pr: string, target = "converge") => ({ id, kind: "connector", connector: { target, payload: { pr } } });
  const g = (nodes: unknown[]) => ({ name: "g", nodes }) as unknown as DeliveryGraph;
  const user = { kind: "user", username: "alice", login: "alice", roles: [], groups: [], claims: {} } as unknown as Caller;
  const anonymous = { kind: "anonymous", roles: [], groups: [], claims: {} } as unknown as Caller;
  const rows: { name: string; nodes: unknown[]; opts?: { repository?: string; baseBranch?: string; repoless?: boolean }; repos: string[]; unresolved: string[] }[] = [
    { name: "agent checkout", nodes: [agent("a", "Implement it", "acme/api")], repos: ["acme/api"], unresolved: [] },
    { name: "agent run-level checkout", nodes: [agent("a", "Implement it")], opts: { repository: "acme/web", baseBranch: "main" }, repos: ["acme/web"], unresolved: [] },
    { name: "agent same-repo claim", nodes: [agent("a", "Fixes #4", "acme/api")], repos: ["acme/api"], unresolved: [] },
    { name: "agent cross-repo claim", nodes: [agent("a", "Implement it. Closes acme/other#9", "acme/api")], repos: ["acme/api", "acme/other"], unresolved: [] },
    { name: "repoless agent cross-repo claim", nodes: [agent("a", "Closes acme/other#9")], repos: ["acme/other"], unresolved: [] },
    { name: "sequenced issues (agent per issue)", nodes: [agent("s1", "Closes #1", "acme/api"), agent("s2", "Closes acme/web#2", "acme/api")], repos: ["acme/api", "acme/web"], unresolved: [] },
    { name: "connector literal PR", nodes: [connector("c", "acme/api#3", "converge-merge")], repos: ["acme/api"], unresolved: [] },
    { name: "connector bound to an agent's PR fact", nodes: [agent("open", "Implement it", "acme/api"), connector("c", "open.pr")], repos: ["acme/api"], unresolved: [] },
    { name: "connector bound to an agent's ALTERNATE PR fact", nodes: [agent("open", "Implement it", "acme/api"), connector("c", "open.otherPr")], repos: ["acme/api"], unresolved: ["c"] },
    { name: "connector bound to a non-agent fact", nodes: [{ id: "w", kind: "wait", wait: { kind: "pr", target: "acme/x#1" } }, connector("c", "w.pr")], repos: [], unresolved: ["c"] },
    { name: "connector bound to a repoless agent", nodes: [agent("open", "Implement it"), connector("c", "open.pr")], repos: [], unresolved: ["c"] },
    { name: "repoless run: connector bound to a declared-repo agent's PR", nodes: [agent("open", "Implement it", "acme/api"), connector("c", "open.pr")], opts: { repoless: true }, repos: ["acme/api"], unresolved: ["c"] },
    { name: "repoless run: connector literal PR", nodes: [connector("c", "acme/api#3")], opts: { repoless: true }, repos: ["acme/api"], unresolved: [] },
    { name: "issue #1940: agent converge with a checkout", nodes: [{ id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement it", repository: "acme/api", converge: true } }], repos: ["acme/api"], unresolved: [] },
    { name: "issue #1940: repoless agent merge enrollment is unpinned", nodes: [{ id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement it", merge: true } }], opts: { repoless: true }, repos: [], unresolved: ["a"] },
    { name: "issue #1940: agent converge with no resolvable checkout is unpinned", nodes: [{ id: "a", kind: "agent", agent: { jobType: "senior:feature", prompt: "Implement it", converge: true } }], repos: [], unresolved: ["a"] },
    { name: "non-converge connector", nodes: [{ id: "c", kind: "connector", connector: { target: "slack", payload: {} } }], repos: [], unresolved: [] },
    { name: "wait + human act on no repository", nodes: [{ id: "w", kind: "wait", wait: { kind: "pr", target: "acme/x#1" } }, { id: "h", kind: "human" }], repos: [], unresolved: [] },
  ];
  for (const row of rows) {
    const scope = deliveryGraphRepoScope(g(row.nodes), row.opts ?? {});
    assert.deepEqual([...scope.repos].sort(), row.repos, `${row.name}: repos`);
    assert.deepEqual(scope.unresolved, row.unresolved, `${row.name}: unresolved`);
    // Auth disabled: never refused (behaviour unchanged). Auth enabled: refused iff any node is unresolved.
    assert.equal(unresolvedRepoRefusal(scope, undefined), null, `${row.name}: auth off (no caller)`);
    assert.equal(unresolvedRepoRefusal(scope, anonymous), null, `${row.name}: auth off (anonymous)`);
    assert.equal(unresolvedRepoRefusal(scope, user) !== null, row.unresolved.length > 0, `${row.name}: auth on`);
  }
});

test("issue #1189 review: escalations route on the single effective repository (digest-only sequences declare it per node)", () => {
  assert.equal(routingRepository(new Set(["acme/api"])), "acme/api");
  assert.equal(routingRepository(new Set(["acme/api", "ACME/api"])), "ACME/api");
  assert.equal(routingRepository(new Set(["acme/api", "acme/web"])), null);
  assert.equal(routingRepository(new Set()), null);
});
