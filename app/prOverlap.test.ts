// Unit tests for automatic overlap detection between in-flight PRs (issue #1134).
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { DataLayer } from "@nanobpm/urban";
import {
  detectPrOverlaps,
  isOverlapEdgeMoot,
  OVERLAP_BEGIN,
  OVERLAP_END,
  type OverlapIo,
  overlapLeader,
  planOverlaps,
  readOverlapsByPr,
  renderOverlapSection,
  significantFiles,
} from "./prOverlap.ts";

// Minimal fake for the two surfaces prOverlap uses: `pr_overlaps` upserts via `open().exec` and
// reads via `table("pr_overlaps").all()/find()`.
function memData(): { data: DataLayer; rows: any[] } {
  const rows: any[] = [];
  const data: any = {
    open: () => ({
      async exec(_sql: string, p: any[]) {
        const [pr_key, other_key, relation, files, created_at] = p;
        const r = rows.find((x) => x.pr_key === pr_key && x.other_key === other_key);
        if (r) Object.assign(r, { relation, files });
        else rows.push({ pr_key, other_key, relation, files, created_at });
      },
    }),
    table: () => ({
      async all() {
        return rows;
      },
      async find(where: any) {
        return rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v));
      },
    }),
  };
  return { data, rows };
}

const A = { prKey: "o/r#1", repo: "o/r", number: 1, status: "waiting_review", createdAt: "2026-11-30T00:00:00Z" };
const B = { prKey: "o/r#2", repo: "o/r", number: 2, status: "converging", createdAt: "2026-11-30T01:00:00Z" };

function fakeIo(files: Record<number, string[]>, bodies: Record<number, string> = {}) {
  const deps: string[] = [];
  const written: Record<number, string> = {};
  const io: OverlapIo = {
    fetchFiles: async (_r, n) => files[Number(n)] ?? [],
    fetchBody: async (_r, n) => written[Number(n)] ?? bodies[Number(n)] ?? "",
    updateBody: async (_r, n, body) => {
      written[Number(n)] = body;
    },
    addDependency: async (pr, dep) => {
      deps.push(`${pr}->${dep}`);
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
  const out = planOverlaps(B, [A], files);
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
  assertEquals(planOverlaps(B, [A], files), []);
});

test("planOverlaps: never creates a dependency cycle with an existing edge", () => {
  const files = new Map([
    [A.prKey, ["src/x.ts"]],
    [B.prKey, ["src/x.ts"]],
  ]);
  // A already declared it depends on B, so B must lead even though A is closer to merging.
  const out = planOverlaps(B, [A], files, new Set([`${A.prKey}->${B.prKey}`]));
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
  const { io, deps, written } = fakeIo({ 1: ["src/x.ts"], 2: ["src/x.ts", "src/y.ts"] }, { 1: "A body", 2: "B body" });
  const found = await detectPrOverlaps(data, B, [A, { ...A, prKey: "other/repo#1", repo: "other/repo" }], new Set(), "", io);
  assertEquals(found.length, 2);
  assertEquals(deps, [`${B.prKey}->${A.prKey}`]);
  const by = await readOverlapsByPr(data);
  assertEquals(by.get(B.prKey)?.[0].relation, "waits-on");
  assertEquals(by.get(A.prKey)?.[0].relation, "leads");
  assert(written[1].includes("Leads https://github.com/o/r/pull/2"));
  assert(written[2].includes("Waits on https://github.com/o/r/pull/1"));
});

test("detectPrOverlaps: no shared files → nothing recorded, no dependency", async () => {
  const { data, rows } = memData();
  const { io, deps } = fakeIo({ 1: ["src/a.ts"], 2: ["src/b.ts"] });
  assertEquals(await detectPrOverlaps(data, B, [A], new Set(), "", io), []);
  assertEquals(deps, []);
  assertEquals(rows, []);
});

test("isOverlapEdgeMoot: a closed overlap leader no longer blocks; an open one or an explicit dep does", async () => {
  const { data } = memData();
  const { io } = fakeIo({ 1: ["src/x.ts"], 2: ["src/x.ts"] });
  await detectPrOverlaps(data, B, [A], new Set(), "", io);
  const closed = async () => ({ merged: false, state: "closed" }) as any;
  const open = async () => ({ merged: false, state: "open" }) as any;
  assertEquals(await isOverlapEdgeMoot(data, B.prKey, A.prKey, "", { fetchState: closed }), true);
  assertEquals(await isOverlapEdgeMoot(data, B.prKey, A.prKey, "", { fetchState: open }), false);
  assertEquals(await isOverlapEdgeMoot(data, B.prKey, "o/r#9", "", { fetchState: closed }), false);
});
