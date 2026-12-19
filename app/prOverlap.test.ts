// Unit tests for automatic overlap detection between in-flight PRs (issue #1134).
import { DEFAULT_OVERLAP_POLICY } from "./overlapPolicy.ts";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import {
  detectPrOverlaps,
  isOverlapEdgeMoot,
  OVERLAP_BEGIN,
  OVERLAP_END,
  type OverlapIo,
  overlapEdgesClosingCycle,
  reverseRetiredOverlapEdges,
  wouldCloseCycle,
  overlapLeader,
  planOverlaps,
  readOverlapsByPr,
  recordOverlaps,
  refreshOverlapBodies,
  OVERLAP_BODY_REFRESH_CAP,
  retryStaleOverlapBodies,
  staleOverlapBodies,
  renderOverlapSection,
  significantFiles,
} from "./prOverlap.ts";

// Minimal fake for the two surfaces prOverlap uses: `pr_overlaps` upserts via `open().exec` and
// reads via `table("pr_overlaps").all()/find()`.
function memData(): { data: DataLayer; rows: any[]; edges: any[]; pending: any[]; prs: any[] } {
  const rows: any[] = [];
  // `pull_requests__tracking`: tracked PRs; B is in flight by default (queue pruning, #1496).
  const prs: any[] = [{ pr_key: "o/r#2", derived_status: "converging" }];
  // `overlap_body_refresh`: the durable body-refresh queue seeded by migration 221 (#1496 review).
  const pending: any[] = [];
  // `pr_dependencies`: the projection only shows a row whose edge exists (#1134 review). Auto-derived
  // from each recorded `waits-on` row unless a test manages `edges` itself.
  const edges: any[] = [];
  let rev = 1;
  let fp: string | null = null;
  const data: any = {
    open: () => ({
      // The durable projection revision (migration 208), bumped by every recorded mutation.
      async query() {
        return [{ rev, fp }];
      },
      async exec(sql: string, p: any[]) {
        if (sql.includes("overlap_body_refresh")) {
          const i = pending.findIndex((x) => x.pr_key === p[0]);
          if (i >= 0) pending.splice(i, 1);
          return;
        }
        if (sql.startsWith("UPDATE overlap_projection_rev")) {
          // stampOverlapProjection's CAS: [fp, expectedRev, expectedFp].
          if (p[1] !== rev || p[2] !== fp) return { changed: 0 };
          rev++;
          fp = p[0];
          return { changed: 1 };
        }
        rev++;
        const [pr_key, other_key, relation, files, created_at] = p;
        const r = rows.find((x) => x.pr_key === pr_key && x.other_key === other_key);
        if (r) Object.assign(r, { relation, files });
        else rows.push({ pr_key, other_key, relation, files, created_at });
        if (relation === "waits-on" && !edges.some((e) => e.pr_key === pr_key && e.depends_on_key === other_key))
          edges.push({ pr_key, depends_on_key: other_key });
      },
    }),
    table: (name: string) => {
      const src =
        name === "pr_dependencies" ? edges : name === "overlap_body_refresh" ? pending : name === "pull_requests__tracking" ? prs : rows;
      return {
        async all() {
          return src;
        },
        async find(where: any) {
          return src.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v));
        },
      };
    },
  };
  return { data, rows, edges, pending, prs };
}

const auto = (pr_key: string, depends_on_key: string) => ({ pr_key, depends_on_key, source: "overlap" });

const A = { prKey: "o/r#1", repo: "o/r", number: 1, status: "waiting_review", createdAt: "2026-11-30T00:00:00Z" };
const B = { prKey: "o/r#2", repo: "o/r", number: 2, status: "converging", createdAt: "2026-11-30T01:00:00Z" };

const SERIALIZE = { ...DEFAULT_OVERLAP_POLICY, serialize: true };

function fakeIo(files: Record<number, string[]>, bodies: Record<number, string> = {}, data?: DataLayer) {
  const deps: string[] = [];
  const written: Record<number, string> = {};
  const io: OverlapIo = {
    // These tests cover the opt-in ordering (issue #1496: off by default).
    policy: async () => SERIALIZE,
    fetchFiles: async (_r, n) => files[Number(n)] ?? [],
    fetchBody: async (_r, n) => written[Number(n)] ?? bodies[Number(n)] ?? "",
    updateBody: async (_r, n, body) => {
      written[Number(n)] = body;
    },
    addDependency: async (pr, dep, rows) => {
      deps.push(`${pr}->${dep}`);
      // The real seam commits the edge and its rows in one transaction (#1134 review).
      if (data) await recordOverlaps(data.open(), rows);
      return true;
    },
  };
  return { io, deps, written };
}

test("significantFiles drops lockfiles and changelogs", () => {
  assertEquals(significantFiles(["a/package-lock.json", "CHANGELOG.md", "src/x.ts", "src/x.ts", " "]), ["src/x.ts"]);
});

test("overlapLeader prefers the PR closer to merging, then the earlier one", () => {
  assertEquals(overlapLeader({ ...B, status: "waiting_merge" }, A).prKey, B.prKey);
  assertEquals(overlapLeader(A, { ...B, status: "waiting_review" }).prKey, A.prKey);
});

test("planOverlaps: two runs on the same files are serialised (the later waits on the leader)", () => {
  const files = new Map([
    [A.prKey, ["src/client.ts", "package-lock.json"]],
    [B.prKey, ["src/client.ts", "src/other.ts"]],
  ]);
  const out = planOverlaps(B, [A], files, new Set(), () => false, { serialize: true });
  assertEquals(out, [
    { prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["src/client.ts"] },
    { prKey: A.prKey, other: B.prKey, relation: "leads", files: ["src/client.ts"] },
  ]);
});

test("planOverlaps: only shared lockfiles is not an overlap", () => {
  const files = new Map([
    [A.prKey, ["package-lock.json"]],
    [B.prKey, ["package-lock.json", "src/b.ts"]],
  ]);
  assertEquals(planOverlaps(B, [A], files, new Set(), () => false, { serialize: true }), []);
});

test("planOverlaps: never creates a dependency cycle with an existing edge", () => {
  const files = new Map([
    [A.prKey, ["src/x.ts"]],
    [B.prKey, ["src/x.ts"]],
  ]);
  // A already declared it depends on B, so B must lead even though A is closer to merging.
  const out = planOverlaps(B, [A], files, new Set([`${A.prKey}->${B.prKey}`]), () => false, { serialize: true });
  assertEquals(out[0], { prKey: A.prKey, other: B.prKey, relation: "waits-on", files: ["src/x.ts"] });
});

test("renderOverlapSection appends, replaces idempotently, and removes", () => {
  const ov = [{ prKey: B.prKey, other: A.prKey, relation: "waits-on" as const, files: ["src/x.ts"] }];
  const once = renderOverlapSection("Body\n", ov);
  assert(once.startsWith("Body\n\n" + OVERLAP_BEGIN));
  assert(once.includes("https://github.com/o/r/pull/1"));
  assert(once.endsWith(OVERLAP_END));
  assertEquals(renderOverlapSection(once, ov), once);
  assertEquals(renderOverlapSection(once, []), "Body");
});

test("detectPrOverlaps serialises, records both directions, and writes both PR bodies", async () => {
  const { data } = memData();
  const { io, deps, written } = fakeIo({ 1: ["src/x.ts"], 2: ["src/x.ts", "src/y.ts"] }, { 1: "A body", 2: "B body" }, data);
  const found = await detectPrOverlaps(data, B, [A, { ...A, prKey: "other/repo#1", repo: "other/repo" }], new Set(), "", io);
  assertEquals(found.length, 2);
  assertEquals(deps, [`${B.prKey}->${A.prKey}`]);
  const by = await readOverlapsByPr(data);
  assertEquals(by.get(B.prKey)?.[0].relation, "waits-on");
  assertEquals(by.get(A.prKey)?.[0].relation, "leads");
  assert(written[1].includes("Leads https://github.com/o/r/pull/2"));
  assert(written[2].includes("Waits on https://github.com/o/r/pull/1"));
});

test("readOverlapsByPr: a pair whose ordering edge is gone (waived / retired) is hidden from status and bodies", async () => {
  const { data, edges } = memData();
  await recordOverlaps(data.open(), [
    { prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] },
    { prKey: A.prKey, other: B.prKey, relation: "leads", files: ["x"] },
  ]);
  assertEquals((await readOverlapsByPr(data)).get(B.prKey)?.length, 1);
  edges.splice(0); // the merge stage waived the dead leader's automatic edge
  const by = await readOverlapsByPr(data);
  assertEquals(by.get(A.prKey), undefined);
  assertEquals(by.get(B.prKey), undefined);
});

test("refreshOverlapBodies: drops a section whose ordering no longer exists", async () => {
  const { data, edges } = memData();
  await recordOverlaps(data.open(), [{ prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] }]);
  edges.splice(0);
  const stale = renderOverlapSection("hello", [{ prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] }]);
  const { io, written } = fakeIo({}, { 2: stale });
  await refreshOverlapBodies(data, [B.prKey], "", io);
  assertEquals(stripRev(written[2]), "hello");
});

test("detectPrOverlaps: no shared files → nothing recorded, no dependency", async () => {
  const { data, rows } = memData();
  const { io, deps } = fakeIo({ 1: ["src/a.ts"], 2: ["src/b.ts"] }, {}, data);
  assertEquals(await detectPrOverlaps(data, B, [A], new Set(), "", io), []);
  assertEquals(deps, []);
  assertEquals(rows, []);
});

test("isOverlapEdgeMoot: a closed overlap leader no longer blocks; an open one or an explicit dep does", async () => {
  const { data } = memData();
  const { io } = fakeIo({ 1: ["src/x.ts"], 2: ["src/x.ts"] }, {}, data);
  await detectPrOverlaps(data, B, [A], new Set(), "", io);
  const closed = async () => ({ merged: false, state: "closed" }) as any;
  const open = async () => ({ merged: false, state: "open" }) as any;
  const live = async () => ({ status: "converging" });
  assertEquals(await isOverlapEdgeMoot(data, auto(B.prKey, A.prKey), "", { fetchState: closed, fetchLeader: live }), true);
  assertEquals(await isOverlapEdgeMoot(data, auto(B.prKey, A.prKey), "", { fetchState: open, fetchLeader: live }), false);
  assertEquals(await isOverlapEdgeMoot(data, auto(B.prKey, "o/r#9"), "", { fetchState: closed, fetchLeader: live }), false);
});

test("isOverlapEdgeMoot: a leader nwf stopped driving no longer blocks even with its PR still open", async () => {
  const { data } = memData();
  const { io } = fakeIo({ 1: ["src/x.ts"], 2: ["src/x.ts"] }, {}, data);
  await detectPrOverlaps(data, B, [A], new Set(), "", io);
  const open = async () => ({ merged: false, state: "open" }) as any;
  const moot = (row: any) => isOverlapEdgeMoot(data, auto(B.prKey, A.prKey), "", { fetchState: open, fetchLeader: async () => row });
  assertEquals(await moot({ status: "abandoned" }), true);
  assertEquals(await moot({ status: "waiting_review", derived_status: "abandoned" }), true);
  assertEquals(await moot({ status: "converged", merge_requested: 0 }), true);
  assertEquals(await moot(null), true);
  assertEquals(await moot({ status: "converged", merge_requested: 1 }), false);
  assertEquals(await moot({ status: "escalated" }), false);
});

test("planOverlaps: a transitive chain never closes into a dependency cycle", () => {
  const a = { prKey: "o/r#1", status: "waiting_merge", createdAt: "1" };
  const c = { prKey: "o/r#3", status: "converging", createdAt: "3" };
  // A is closer to merging (would lead C), but A -> B -> C already exists, so C -> A would cycle.
  const files = new Map([[a.prKey, ["src/x.ts"]], [c.prKey, ["src/x.ts"]]]);
  const out = planOverlaps(c, [a], files, new Set(["o/r#1->o/r#2", "o/r#2->o/r#3"]), () => false, { serialize: true });
  // A transitively waits on C, so C must lead (flip), never C -> A.
  assertEquals(out.find((o) => o.relation === "waits-on"), { prKey: a.prKey, other: c.prKey, relation: "waits-on", files: ["src/x.ts"] });
  // Both orders cyclic → no edge.
  assertEquals(planOverlaps(c, [a], files, new Set(["o/r#1->o/r#3", "o/r#3->o/r#1"]), () => false, { serialize: true }), []);
});

test("isOverlapEdgeMoot: an explicit dependency that also overlaps is never waived (provenance)", async () => {
  const { data } = memData();
  const { io } = fakeIo({ 1: ["src/x.ts"], 2: ["src/x.ts"] }, {}, data);
  await detectPrOverlaps(data, B, [A], new Set([`${B.prKey}->${A.prKey}`]), "", io);
  const closed = async () => ({ merged: false, state: "closed" }) as any;
  const gone = async () => null;
  for (const source of [null, undefined, "", "explicit"]) {
    const dep = { pr_key: B.prKey, depends_on_key: A.prKey, source };
    assertEquals(await isOverlapEdgeMoot(data, dep, "", { fetchState: closed, fetchLeader: gone }), false);
  }
});

test("planOverlaps: a pair already ordered by a merge-exclusion lane gets no overlap edge (lane order is canonical)", () => {
  const files = new Map([
    [A.prKey, ["src/client.ts"]],
    [B.prKey, ["src/client.ts"]],
  ]);
  assertEquals(planOverlaps(B, [A], files, new Set(), () => true, { serialize: true }), []);
  assertEquals(planOverlaps(B, [A], files, new Set(), () => false, { serialize: true }).length, 2);
});

test("overlapEdgesClosingCycle: only overlap-sourced edges on a to ⇝ from path are returned", () => {
  const edges = [
    { pr_key: "b", depends_on_key: "a", source: "overlap" },
    { pr_key: "c", depends_on_key: "b", source: null },
    { pr_key: "d", depends_on_key: "a", source: "overlap" }, // not on a c ⇝ a path
  ];
  assertEquals(overlapEdgesClosingCycle(edges, "a", "c"), [{ pr_key: "b", depends_on_key: "a" }]);
  assertEquals(overlapEdgesClosingCycle(edges, "a", "x"), []);
  assertEquals(overlapEdgesClosingCycle([{ pr_key: "b", depends_on_key: "a", source: null }], "a", "b"), []);
});

test("reverseRetiredOverlapEdges: multiple retired automatic edges are re-planned, keeping every pair ordered", () => {
  // auto b->a and c->b, then explicit a->c retires both; the re-plan must keep b serialised with a and c.
  const edges = [auto("b", "a"), auto("c", "b"), { pr_key: "a", depends_on_key: "c", source: null }];
  const retired = overlapEdgesClosingCycle(edges, "a", "c");
  assertEquals(retired.length, 2);
  const kept = [{ pr_key: "a", depends_on_key: "c" }];
  const rev = reverseRetiredOverlapEdges(kept, retired);
  assertEquals(rev.length, 2);
  const graph = [...kept, ...rev];
  for (const e of graph) assertEquals(wouldCloseCycle(graph.filter((x) => x !== e), e.pr_key, e.depends_on_key), false);
});

test("planOverlaps: a lane ordering joins the cycle check (A lane B, A -> C; C overlapping B adds no C -> B)", () => {
  const C = { prKey: "o/r#3", repo: "o/r", number: 3, status: "converging", createdAt: "2026-11-30T02:00:00Z" };
  const Bw = { ...B, status: "waiting_review" };
  const files = new Map([
    [C.prKey, ["src/x.ts"]],
    [Bw.prKey, ["src/x.ts"]],
  ]);
  const existing = new Set([`${A.prKey}->${C.prKey}`, `${A.prKey}->${Bw.prKey}`, `${Bw.prKey}->${A.prKey}`]);
  const out = planOverlaps(C, [Bw], files, existing, () => false, { serialize: true });
  // C -> B would close C ⇝ B ⇝(lane) A ⇝ C, so the planner orders the pair the safe way round.
  assertEquals(out.filter((o) => o.relation === "waits-on").map((o) => `${o.prKey}->${o.other}`), [`${Bw.prKey}->${C.prKey}`]);
});

test("detectPrOverlaps: an edge refused at commit time (graph changed concurrently) is not recorded", async () => {
  const { data, rows } = memData();
  const { io } = fakeIo({ 1: ["src/x.ts"], 2: ["src/x.ts"] }, {}, data);
  io.addDependency = async () => false;
  const found = await detectPrOverlaps(data, B, [A], new Set(), "", io);
  assertEquals(found, []);
  assertEquals(rows.length, 0);
});

test("detectPrOverlaps: each edge is committed together with BOTH of its overlap rows (one atomic write)", async () => {
  const { data, rows } = memData();
  const { io } = fakeIo({ 1: ["src/x.ts"], 2: ["src/x.ts"] });
  const seen: string[][] = [];
  io.addDependency = async (pr, dep, pair) => {
    seen.push([`${pr}->${dep}`, ...pair.map((o) => `${o.prKey}:${o.relation}:${o.other}`).sort()]);
    return true;
  };
  await detectPrOverlaps(data, B, [A], new Set(), "", io);
  assertEquals(seen.length, 1);
  assertEquals(seen[0].length, 3);
  assert(seen[0].some((s) => s.includes(":waits-on:")) && seen[0].some((s) => s.includes(":leads:")));
  // Nothing is written outside the seam: the rows exist only if the edge commit wrote them.
  assertEquals(rows.length, 0);
});

// ── Human review (#1134): no deadlock, enrollment failure never strands, age breaks ties ──

test("planOverlaps: a two-run cycle is broken — B already waits on A, so A never waits on B", () => {
  const files = new Map([
    [A.prKey, ["src/x.ts"]],
    [B.prKey, ["src/x.ts"]],
  ]);
  // Both at the same stage: PR age decides (the older A leads) and the existing B -> A edge agrees.
  const a = { ...A, status: "converging" };
  const out = planOverlaps(a, [B], files, new Set([`${B.prKey}->${A.prKey}`]), () => false, { serialize: true });
  assertEquals(out.filter((o) => o.relation === "waits-on").map((o) => `${o.prKey}->${o.other}`), [`${B.prKey}->${A.prKey}`]);
  assert(!wouldCloseCycle([{ pr_key: B.prKey, depends_on_key: A.prKey }], B.prKey, A.prKey));
  assert(wouldCloseCycle([{ pr_key: B.prKey, depends_on_key: A.prKey }], A.prKey, B.prKey));
});

test("planOverlaps: same-stage runs are ordered by PR age (older leads), whichever enrolls second", () => {
  const files = new Map([
    [A.prKey, ["src/x.ts"]],
    [B.prKey, ["src/x.ts"]],
  ]);
  const a = { ...A, status: "converging" };
  for (const out of [planOverlaps(a, [B], files, new Set(), () => false, { serialize: true }), planOverlaps(B, [a], files, new Set(), () => false, { serialize: true })]) {
    assertEquals(out.find((o) => o.relation === "waits-on"), { prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["src/x.ts"] });
  }
});

test("detectPrOverlaps: an enrollment failure (edge commit throws) skips that edge and proceeds", async () => {
  const C = { prKey: "o/r#3", repo: "o/r", number: 3, status: "converging", createdAt: "2026-11-30T02:00:00Z" };
  const { data } = memData();
  const { io } = fakeIo({ 1: ["src/x.ts"], 2: ["src/x.ts"], 3: ["src/x.ts"] });
  const committed: string[] = [];
  io.addDependency = async (pr, dep) => {
    if (dep === A.prKey) throw new Error("db locked");
    committed.push(`${pr}->${dep}`);
    return true;
  };
  const found = await detectPrOverlaps(data, C, [A, B], new Set(), "", io);
  assertEquals(committed, [`${C.prKey}->${B.prKey}`]);
  assert(found.every((o) => o.other !== A.prKey && o.prKey !== A.prKey));
});

test("detectPrOverlaps: an unreadable file list for the enrolling PR never throws (run proceeds)", async () => {
  const { data } = memData();
  const { io, deps } = fakeIo({});
  io.fetchFiles = async () => {
    throw new Error("github 502");
  };
  assertEquals(await detectPrOverlaps(data, B, [A], new Set(), "", io), []);
  assertEquals(deps, []);
});

test("overlapEdgesClosingCycle: a late explicit edge closing a cycle THROUGH a merge lane retires the automatic edge", () => {
  // A(#1) and B(#2) share a lane (modelled both ways); automatic C(#3) -> B; then A declares A -> C.
  const lane = [
    { pr_key: "o/r#1", depends_on_key: "o/r#2", source: "lane" },
    { pr_key: "o/r#2", depends_on_key: "o/r#1", source: "lane" },
  ];
  const graph = [auto("o/r#3", "o/r#2"), ...lane];
  assertEquals(overlapEdgesClosingCycle([auto("o/r#3", "o/r#2")], "o/r#1", "o/r#3"), []); // lane-blind: missed
  assertEquals(overlapEdgesClosingCycle(graph, "o/r#1", "o/r#3"), [{ pr_key: "o/r#3", depends_on_key: "o/r#2" }]);
  // Reversal planning sees the lane too: B -> C is acyclic given A -> C and the lane.
  const kept = [{ pr_key: "o/r#1", depends_on_key: "o/r#3" }, ...lane];
  assertEquals(reverseRetiredOverlapEdges(kept, [{ pr_key: "o/r#3", depends_on_key: "o/r#2" }]), [
    { pr_key: "o/r#2", depends_on_key: "o/r#3" },
  ]);
});

test("detectPrOverlaps: a GitHub call that never settles is bounded — the pass skips it instead of hanging (#1137 review)", async () => {
  const { data } = memData();
  const base = fakeIo({ 1: ["src/x.ts"], 2: ["src/x.ts"] }, { 1: "A", 2: "B" }, data);
  // The peer's file read hangs forever: without a deadline this pass (awaited under the repo-wide
  // overlap lock before createInstance) would never return and block every later enrollment.
  const io: OverlapIo = {
    ...base.io,
    fetchFiles: (repo, number, token) => (Number(number) === 1 ? new Promise(() => {}) : base.io.fetchFiles(repo, number, token)),
  };
  const found = await detectPrOverlaps(data, B, [A], new Set(), "", io, () => false, 20);
  assertEquals(found, []);
  assertEquals(base.deps, []);
  // A hung SELF read is bounded too.
  const selfHung: OverlapIo = { ...base.io, fetchFiles: () => new Promise(() => {}) };
  assertEquals(await detectPrOverlaps(data, B, [A], new Set(), "", selfHung, () => false, 20), []);
});

test("refreshOverlapBodies: a hung body read/update is bounded (#1137 review)", async () => {
  const { data } = memData();
  await recordOverlaps(data.open(), [{ prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] }]);
  const io = { fetchBody: () => new Promise<string | null>(() => {}), updateBody: async () => "updated" };
  await refreshOverlapBodies(data, [B.prKey], "", io, 20);
  const io2 = { fetchBody: async () => "b", updateBody: () => new Promise<unknown>(() => {}) };
  await refreshOverlapBodies(data, [B.prKey], "", io2, 20);
});

test("isOverlapEdgeMoot PR #1137 review: a cancelled/escalated leader still in its landing queue keeps blocking until GitHub reports it closed", async () => {
  const { data } = memData();
  const { io } = fakeIo({ 1: ["src/x.ts"], 2: ["src/x.ts"] }, {}, data);
  await detectPrOverlaps(data, B, [A], new Set(), "", io);
  const open = async () => ({ merged: false, state: "open" }) as any;
  const closed = async () => ({ merged: false, state: "closed" }) as any;
  let comments: any[] = [];
  const check = (row: any, queued: boolean, fetchState = open) =>
    isOverlapEdgeMoot(data, auto(B.prKey, A.prKey), "", { fetchState, fetchLeader: async () => row, queueOutstanding: async () => queued, readComments: async () => comments });
  // Cancelled while queued: base status frozen at `queued`, derived `abandoned` — still blocks.
  assertEquals(await check({ status: "queued", derived_status: "abandoned" }, true), false);
  // Escalated / abandoned / untracked with an outstanding queue entry — still blocks.
  assertEquals(await check({ status: "escalated" }, true), false);
  assertEquals(await check({ status: "abandoned" }, true), false);
  assertEquals(await check(null, true), false);
  assertEquals(await check({ status: "converged", merge_requested: 0 }, true), false);
  // GitHub reports it closed → the entry is gone, so the edge is moot.
  assertEquals(await check({ status: "queued", derived_status: "abandoned" }, true, closed), true);
  // A confirmed native dequeue (`mergeQueueEntry === false`) is moot — same rule as the barrier.
  assertEquals(await check({ status: "abandoned" }, true, async () => ({ merged: false, state: "open", mergeQueueEntry: false }) as any), true);
  // An ACTIVELY managed leader evicted from its queue is re-armed and re-enqueued: queue absence
  // must not waive the edge (PR #1137 review) — only a closed-unmerged leader does.
  const offQueue = async () => ({ merged: false, state: "open", mergeQueueEntry: false }) as any;
  assertEquals(await check({ status: "queued" }, true, offQueue), false);
  assertEquals(await check({ status: "escalated" }, true, offQueue), false);
  assertEquals(await check({ status: "queued" }, true, closed), true);
  // Mergify repo: its own newest status says the leader LEFT the queue → moot.
  comments = [{ id: 1, login: "mergify[bot]", body: "### 🛑 Queue command cancelled", createdAt: "2026-12-05T07:00:00Z" }];
  assertEquals(await check({ status: "abandoned" }, true), true);
  assertEquals(await check({ status: "escalated" }, true), false);
  // A departure OLDER than the outstanding enqueue attempt cannot clear it (PR #1137 review).
  const checkSince = (since: string) =>
    isOverlapEdgeMoot(data, auto(B.prKey, A.prKey), "", { fetchState: open, fetchLeader: async () => ({ status: "abandoned" }), queueOutstanding: async () => ({ since }), readComments: async () => comments });
  assertEquals(await checkSince("2026-12-05T08:00:00Z"), false);
  assertEquals(await checkSince("2026-12-05T06:00:00Z"), true);
  comments = [];
  // Withdrawal confirmed (ledger cleared) → the stopped leader is moot as before.
  assertEquals(await check({ status: "abandoned" }, false), true);
});

test("refreshOverlapBodies: a stale refresh cannot overwrite a later corrected body (#1232)", async () => {
  const { data, edges } = memData();
  // Enrollment projected B waits-on A.
  await recordOverlaps(data.open(), [{ prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] }]);
  let body = "hello";
  let releaseFirst!: () => void;
  const firstFetch = new Promise<void>((r) => (releaseFirst = r));
  let fetches = 0;
  const io: Pick<OverlapIo, "fetchBody" | "updateBody"> = {
    fetchBody: async () => {
      fetches++;
      if (fetches === 1) await firstFetch; // the enrollment refresh stalls on GitHub
      return body;
    },
    updateBody: async (_r, _n, next) => {
      body = next;
    },
  };
  const stale = refreshOverlapBodies(data, [B.prKey], "", io);
  await new Promise((r) => setTimeout(r, 5));
  // An explicit declaration retires the automatic B → A ordering, then refreshes.
  edges.splice(0);
  const corrected = refreshOverlapBodies(data, [B.prKey], "", io);
  await new Promise((r) => setTimeout(r, 5));
  releaseFirst();
  await Promise.all([stale, corrected]);
  assertEquals(stripRev(body), "hello");
});

test("refreshOverlapBodies: a failed refresh retries with backoff, then a success clears the released wait (#1279 review)", async () => {
  const { data, edges } = memData();
  await recordOverlaps(data.open(), [{ prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] }]);
  edges.splice(0); // the wait was released
  const shown = renderOverlapSection("hello", [{ prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] }]);
  let calls = 0;
  const written: string[] = [];
  const io = {
    fetchBody: async () => {
      calls++;
      if (calls < 3) throw new Error("502");
      return shown;
    },
    updateBody: async (_r: string, _n: number | string, b: string) => written.push(b),
  };
  const ok = await refreshOverlapBodies(data, [B.prKey], "", io, 50, { attempts: 3, baseDelayMs: 1 });
  assertEquals(calls, 4, "three reads (two failed) + the CAS re-read before the write");
  assertEquals(ok, [B.prKey]);
  assertEquals(written.map(stripRev), ["hello"]);
  assertEquals(staleOverlapBodies().has(B.prKey), false);
});

test("refreshOverlapBodies: exhausted retries mark the PR stale; a later success clears it (#1279 review)", async () => {
  const { data, edges } = memData();
  await recordOverlaps(data.open(), [{ prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] }]);
  edges.splice(0);
  const shown = renderOverlapSection("hello", [{ prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] }]);
  let calls = 0;
  const failing = { fetchBody: async () => { calls++; throw new Error("boom"); }, updateBody: async () => "x" };
  assertEquals(await refreshOverlapBodies(data, [B.prKey], "", failing, 50, { attempts: 2, baseDelayMs: 1 }), []);
  assertEquals(calls, 2);
  assertEquals(staleOverlapBodies().has(B.prKey), true);
  const written: string[] = [];
  const good = { fetchBody: async () => shown, updateBody: async (_r: string, _n: number | string, b: string) => written.push(b) };
  assertEquals(await refreshOverlapBodies(data, [B.prKey], "", good, 50, { attempts: 2, baseDelayMs: 1 }), [B.prKey]);
  assertEquals(written.map(stripRev), ["hello"]);
  assertEquals(staleOverlapBodies().has(B.prKey), false);
});

test("retryStaleOverlapBodies: the poller retries a stale body with no remaining edge (#1279 review)", async () => {
  const { data, edges } = memData();
  await recordOverlaps(data.open(), [{ prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] }]);
  edges.splice(0);
  const shown = renderOverlapSection("hello", [{ prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] }]);
  const failing = { fetchBody: async () => { throw new Error("boom"); }, updateBody: async () => "x" };
  await refreshOverlapBodies(data, [B.prKey], "", failing, 50, { attempts: 1, baseDelayMs: 1 });
  assertEquals(staleOverlapBodies().has(B.prKey), true);
  const written: string[] = [];
  const good = { fetchBody: async () => shown, updateBody: async (_r: string, _n: number | string, b: string) => written.push(b) };
  assertEquals(await retryStaleOverlapBodies(data, "", good, 50, { attempts: 1, baseDelayMs: 1 }), [B.prKey]);
  assertEquals(written.map(stripRev), ["hello"]);
  assertEquals(staleOverlapBodies().has(B.prKey), false);
  assertEquals(await retryStaleOverlapBodies(data, "", good, 50, { attempts: 1, baseDelayMs: 1 }), []);
});

/** Strip the overlap revision marker (issue #1139) so body assertions compare the rendered content. */
function stripRev(body: string | undefined): string {
  return (body ?? "").replace(/\n*<!-- nwf-overlap:rev \d+ -->/g, "");
}

test("retryStaleOverlapBodies: drains the migration-221 refresh queue once a body is re-rendered (#1496 review)", async () => {
  const { data, pending } = memData();
  pending.push({ pr_key: B.prKey });
  const shown = renderOverlapSection("hello", [{ prKey: B.prKey, other: A.prKey, relation: "waits-on", files: ["x"] }]);
  const written: string[] = [];
  const good = { fetchBody: async () => shown, updateBody: async (_r: string, _n: number | string, b: string) => written.push(b) };
  assertEquals(await retryStaleOverlapBodies(data, "", good, 50, { attempts: 1, baseDelayMs: 1 }), [B.prKey]);
  assertEquals(written.map(stripRev), ["hello"]);
  assertEquals(pending, []);
  assertEquals(await retryStaleOverlapBodies(data, "", good, 50, { attempts: 1, baseDelayMs: 1 }), []);
});

test("planOverlaps: an omitted serialize option orders nothing (#1496 closer-look)", () => {
  const files = new Map([
    [A.prKey, ["src/x.ts"]],
    [B.prKey, ["src/x.ts"]],
  ]);
  const out = planOverlaps(B, [A], files);
  assertEquals(out.length > 0, true);
  assertEquals(out.every((o) => o.relation === "informational"), true);
});

test("retryStaleOverlapBodies: refreshes at most OVERLAP_BODY_REFRESH_CAP queued keys per call (#1496 closer-look)", async () => {
  const { data, pending, prs } = memData();
  for (let n = 100; n < 100 + OVERLAP_BODY_REFRESH_CAP + 5; n++) {
    pending.push({ pr_key: `o/r#${n}` });
    prs.push({ pr_key: `o/r#${n}`, derived_status: "converging" });
  }
  const good = { fetchBody: async () => "hello", updateBody: async () => undefined };
  const first = await retryStaleOverlapBodies(data, "", good, 50, { attempts: 1, baseDelayMs: 1 });
  assertEquals(first.length, OVERLAP_BODY_REFRESH_CAP);
  assertEquals(pending.length, 5);
  assertEquals((await retryStaleOverlapBodies(data, "", good, 50, { attempts: 1, baseDelayMs: 1 })).length, 5);
  assertEquals(pending, []);
});

test("retryStaleOverlapBodies: a transient failure keeps the queue row for a later pass (#1496 review)", async () => {
  const { data, pending } = memData();
  pending.push({ pr_key: B.prKey });
  const failing = { fetchBody: async () => { throw new Error("502"); }, updateBody: async () => undefined };
  assertEquals(await retryStaleOverlapBodies(data, "", failing, 50, { attempts: 2, baseDelayMs: 1 }), []);
  assertEquals(pending, [{ pr_key: B.prKey }]);
  assertEquals(staleOverlapBodies().has(B.prKey), true);
  const good = { fetchBody: async () => "hello", updateBody: async () => undefined };
  assertEquals(await retryStaleOverlapBodies(data, "", good, 50, { attempts: 1, baseDelayMs: 1 }), [B.prKey]);
  assertEquals(pending, []);
  assertEquals(staleOverlapBodies().has(B.prKey), false);
});

test("retryStaleOverlapBodies: persistently failing keys rotate and never starve a healthy one past the cap (#1496 review)", async () => {
  const { data, pending, prs } = memData();
  const bad = new Set<string>();
  for (let n = 200; n < 200 + OVERLAP_BODY_REFRESH_CAP; n++) bad.add(`o/r#${n}`);
  for (const k of [...bad, "o/r#299"]) {
    pending.push({ pr_key: k });
    prs.push({ pr_key: k, derived_status: "converging" });
  }
  const io = {
    fetchBody: async (_r: string, n: number | string) => {
      if (bad.has(`o/r#${n}`)) throw new Error("boom");
      return "hello";
    },
    updateBody: async () => undefined,
  };
  assertEquals(await retryStaleOverlapBodies(data, "", io, 50, { attempts: 1, baseDelayMs: 1 }), []);
  assertEquals(await retryStaleOverlapBodies(data, "", io, 50, { attempts: 1, baseDelayMs: 1 }), ["o/r#299"]);
  // Terminal PRs are pruned from both the queue and the stale set.
  for (const p of prs) p.derived_status = "merged";
  await retryStaleOverlapBodies(data, "", io, 50, { attempts: 1, baseDelayMs: 1 });
  assertEquals(pending, []);
  assertEquals([...bad].some((k) => staleOverlapBodies().has(k)), false);
});

test("retryStaleOverlapBodies: a queued PR that is terminal or untracked is dropped without a fetch (#1496 closer-look)", async () => {
  const { data, pending, prs } = memData();
  prs.push({ pr_key: "o/r#7", derived_status: "merged" });
  pending.push({ pr_key: "o/r#7" }, { pr_key: "o/r#8" });
  let calls = 0;
  const io = { fetchBody: async () => { calls++; return "x"; }, updateBody: async () => undefined };
  assertEquals(await retryStaleOverlapBodies(data, "", io, 50, { attempts: 1, baseDelayMs: 1 }), []);
  assertEquals(calls, 0);
  assertEquals(pending, []);
});

test("retryStaleOverlapBodies: an unreadable projection keeps the queue row and never strips the section (#1496 review)", async () => {
  for (const broken of ["pr_overlaps", "pr_dependencies"]) {
    const { data, pending } = memData();
    pending.push({ pr_key: B.prKey });
    const realTable = data.table;
    let down = true;
    (data as any).table = (name: string, ...rest: unknown[]) => {
      const t = (realTable as any)(name, ...rest);
      if (down && name === broken)
        return { ...t, all: async () => { throw new Error("SQLITE_BUSY"); } };
      return t;
    };
    const shown = renderOverlapSection("hello", [{ prKey: B.prKey, other: A.prKey, relation: "informational", files: ["x"] }]);
    const written: string[] = [];
    const io = { fetchBody: async () => shown, updateBody: async (_r: string, _n: number | string, b: string) => written.push(b) };
    assertEquals(await retryStaleOverlapBodies(data, "", io, 50, { attempts: 1, baseDelayMs: 1 }), [], broken);
    assertEquals(written, [], broken);
    assertEquals(pending, [{ pr_key: B.prKey }], broken);
    assertEquals(staleOverlapBodies().has(B.prKey), true, broken);
    down = false;
    assertEquals(await retryStaleOverlapBodies(data, "", io, 50, { attempts: 1, baseDelayMs: 1 }), [B.prKey], broken);
    assertEquals(pending, [], broken);
  }
});

test("overlapPolicyOf: unreadable is null; a read protocol without an overlap block is the default", async () => {
  const { overlapPolicyOf } = await import("./prOverlap.ts");
  assertEquals(overlapPolicyOf(null), null);
  assertEquals(overlapPolicyOf({}), DEFAULT_OVERLAP_POLICY);
  assertEquals(overlapPolicyOf({ overlap: SERIALIZE }), SERIALIZE);
});
