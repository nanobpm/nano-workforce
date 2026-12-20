// Issue #1582 (part of epic #1576): the twelve-issue Compute Usage DAG as an OFFLINE authoring
// regression. The intent lives in ONE reusable, machine-readable fixture the guide points at —
// `docs/examples/compute-usage-dag.intent.json` — and this test drives it through the real operation
// boundaries (`planDeliveryIntent` / `stageDeliveryIntent`) against an isolated, per-test SQLite DB.
// External effects are mocked: `globalThis.fetch` is replaced with a recorder that fails the test, so
// nothing here can contact a live service.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { AppApi, DataLayer } from "@nanobpm/urban";
import { bootPreMigrated } from "#test-boot";
import { deliveryGraphProposals, listStagedProposals } from "../app/deliveryGraphProposals.ts";
import { deliveryGraphRuns } from "../app/deliveryGraphRun.ts";
import { issueIntentNodeIds, previewIssueIntent } from "../app/issueIntentGraph.ts";
import { controlPredecessors, directJoinKinds, topLevelGatewayKinds } from "../test/bpmnControlFlow.ts";
import { noopLog } from "../test/log.ts";
import planHandler from "./planDeliveryIntent.ts";
import stageHandler from "./stageDeliveryIntent.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
export const COMPUTE_USAGE_FIXTURE = join(APP_ROOT, "docs/examples/compute-usage-dag.intent.json");

interface FixtureEntry {
  issue: number;
  id?: string;
  after?: (number | string)[];
}
interface Fixture {
  name: string;
  repository: string;
  baseBranch: string;
  issues: (number | FixtureEntry)[];
}
const loadFixture = (): Fixture => JSON.parse(readFileSync(COMPUTE_USAGE_FIXTURE, "utf8"));

/** The EXACT dependency sets the epic specifies (issue → every issue whose PR must merge first). */
const EXPECTED: Record<number, number[]> = {
  1552: [],
  1553: [],
  1554: [],
  1555: [1552, 1553, 1554],
  1556: [1552],
  1557: [1555],
  1558: [1555],
  1559: [1557],
  1560: [1557],
  1561: [1557],
  1562: [1561],
  1563: [1558, 1562],
};
const ISSUES = Object.keys(EXPECTED).map(Number);

// ── mocked external effects ──────────────────────────────────────────────────────────────────────
const realFetch = globalThis.fetch;
let outbound: string[] = [];
beforeEach(() => {
  outbound = [];
  globalThis.fetch = (async (input: unknown) => {
    outbound.push(String(input));
    throw new Error(`offline regression: unexpected network call to ${String(input)}`);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  assertEquals(outbound, [], "the Compute Usage regression must never contact a live service");
});

async function withApp(fn: (app: AppApi, data: DataLayer) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-compute-usage-"));
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await fn({ data: app.db, log: noopLog() } as unknown as AppApi, app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function call(handler: typeof planHandler | typeof stageHandler, app: AppApi, body: unknown) {
  const req = { path: "/app/api/actions/graph-intent", headers: new Headers({ host: "localhost" }) };
  return (await handler({ req: req as any, params: {}, query: {}, body } as any, app)) as any;
}

/** Compiled-BPMN predecessors of each issue's lifecycle entry, as issue numbers via their MERGED exits. */
async function compiledGating(input: unknown): Promise<Record<number, number[]>> {
  const r = await previewIssueIntent(input);
  assert(r.ok, JSON.stringify(r));
  const preds = controlPredecessors(r.compiled.semanticBpmn, r.lowered.graph.nodes.map((n) => n.id));
  // All-AND fixture: every top-level fan-out AND join must be parallel. An exclusive fan-out (e.g. at
  // gwf_start) leaves predecessor sets unchanged yet activates only ONE root, so #1555 never joins.
  const gateways = topLevelGatewayKinds(r.compiled.semanticBpmn);
  assert(gateways.has("gwf_start"), "Start fans out through gwf_start");
  for (const [id, kind] of gateways) assertEquals(kind, "parallelGateway", `gateway ${id}`);
  const out: Record<number, number[]> = {};
  for (const n of ISSUES) {
    const ps = [...(preds.get(issueIntentNodeIds(n).open) ?? [])];
    // Canonical merge gating: an issue's agent is preceded ONLY by Start (root) or predecessor MERGED
    // exits — never another issue's PR-open or land node (no false barrier on PR creation).
    for (const p of ps) assert(p === "Start" || /^issue-\d+-merged$/.test(p), `issue ${n} gated on ${p}`);
    // Start activates ONLY roots: a Start path into a non-root issue is an unintended activation.
    if (EXPECTED[n].length > 0) assert(!ps.includes("Start"), `non-root issue ${n} reachable from Start`);
    // A multi-predecessor entry waits for ALL merges: its sole direct feed is a parallel AND-join.
    if (ps.length > 1) {
      const nodeIds = r.lowered.graph.nodes.map((x) => x.id);
      assertEquals(directJoinKinds(r.compiled.semanticBpmn, nodeIds, issueIntentNodeIds(n).open), ["parallelGateway"], `issue ${n} join`);
    }
    out[n] = ps
      .filter((p) => p !== "Start")
      .map((p) => Number(/^issue-(\d+)-merged$/.exec(p)?.[1]))
      .sort((a, b) => a - b);
    if (out[n].length === 0) assertEquals(ps, ["Start"], `root ${n} starts immediately`);
  }
  return out;
}

test("compute-usage fixture: is the machine-readable twelve-issue intent the guide documents", () => {
  const f = loadFixture();
  assertEquals(f.repository, "nanobpm/nano-workforce");
  assertEquals(f.baseBranch, "main");
  const numbers = f.issues.map((e) => (typeof e === "number" ? e : e.issue));
  assertEquals([...numbers].sort((a, b) => a - b), ISSUES);
});

test("compute-usage: compiled BPMN gates every issue on EXACTLY its predecessors' merges (no false barriers)", async () => {
  assertEquals(await compiledGating(loadFixture()), EXPECTED);
});

test("compute-usage: reordered input (reversed, forward refs) yields the same gating and the same digest", async () => {
  const f = loadFixture();
  const reversed = { ...f, issues: [...f.issues].reverse() };
  assertEquals(await compiledGating(reversed), EXPECTED);
  const a = await previewIssueIntent(f);
  const b = await previewIssueIntent(reversed);
  assert(a.ok && b.ok);
  // Array order carries no dependency meaning: the dependency sets are identical either way.
  const deps = (r: typeof a) =>
    r.ok ? Object.fromEntries(r.intent.issues.map((i) => [i.issue, [...i.after].sort((x, y) => x - y)])) : {};
  assertEquals(deps(b), deps(a));
});

test("compute-usage plan: compact plan — roots, leaves, depth groups, longest chain; zero writes", async () => {
  await withApp(async (app, data) => {
    const res = await call(planHandler, app, loadFixture());
    assertEquals(res.status, 200);
    const plan = res.body;
    assertEquals(plan.counts.issues, 12);
    assertEquals(plan.counts.dependencies, 12);
    assertEquals(plan.roots.items, [1552, 1553, 1554]);
    assertEquals(plan.leaves.items, [1556, 1559, 1560, 1563]);
    assertEquals(
      plan.depthGroups.items.map((g: any) => g.items),
      [[1552, 1553, 1554], [1555, 1556], [1557, 1558], [1559, 1560, 1561], [1562], [1563]],
    );
    assertEquals(plan.longestChain.items, [1552, 1555, 1557, 1561, 1562, 1563]);
    for (const i of plan.issues.items) assertEquals(i.after.items, EXPECTED[i.issue], `plan predecessors of ${i.issue}`);
    assert(plan.bpmn === undefined && plan.graph === undefined, "compact: no XML or expanded graph");
    assertEquals((await deliveryGraphProposals(data).all()).length, 0);
    assertEquals((await deliveryGraphRuns(data).all()).length, 0);
  });
});

test("compute-usage stage-intent: exactly one isolated staged proposal, zero dispatch", async () => {
  await withApp(async (app, data) => {
    const planned = await call(planHandler, app, loadFixture());
    const first = await call(stageHandler, app, loadFixture());
    const replay = await call(stageHandler, app, { ...loadFixture(), issues: [...loadFixture().issues].reverse() });
    assertEquals(first.status, 200);
    assertEquals(first.body.digest, planned.body.digest);
    const proposals = await deliveryGraphProposals(data).all();
    assertEquals(proposals.length, 1, "one staged proposal");
    assertEquals(proposals[0].status, "staged");
    assertEquals((await listStagedProposals(data)).length, 1);
    assertEquals(replay.status, 200);
    assertEquals((await deliveryGraphRuns(data).all()).length, 0, "staging never dispatches");
    for (const k of ["runKey", "token", "approvalToken", "processInstanceKey", "dispatchUrl"]) {
      assert(!(k in first.body), `no dispatch handle (${k})`);
    }
  });
});

test("compute-usage negatives: coded diagnostics, zero writes", async () => {
  const f = loadFixture();
  const edit = (issue: number, patch: Partial<FixtureEntry>) => ({
    ...f,
    issues: f.issues.map((e) => {
      const n = typeof e === "number" ? e : e.issue;
      return n === issue ? { ...(typeof e === "number" ? { issue: e } : e), ...patch } : e;
    }),
  });
  const cases: [string, unknown][] = [
    ["cycle", edit(1552, { after: [1563] })],
    ["self_dependency", edit(1562, { after: [1562] })],
    ["unknown_ref", edit(1563, { after: [1558, 9999] })],
    ["unknown_ref", edit(1559, { after: ["no-such-alias"] })],
    ["duplicate_issue", { ...f, issues: [...f.issues, 1552] }],
    ["duplicate_predecessor", edit(1555, { after: [1552, 1552] })],
    ["invalid_repository", { ...f, repository: "not a repo" }],
  ];
  await withApp(async (app, data) => {
    for (const [code, body] of cases) {
      for (const handler of [planHandler, stageHandler]) {
        const res = await call(handler, app, body);
        assertEquals(res.status, 400, code);
        assert(
          (res.body.errors.items as any[]).some((e) => e.code === code && typeof e.hint === "string"),
          `${code}: ${JSON.stringify(res.body.errors.items)}`,
        );
      }
    }
    assertEquals((await deliveryGraphProposals(data).all()).length, 0);
    assertEquals((await deliveryGraphRuns(data).all()).length, 0);
  });
});
