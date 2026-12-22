// Unit coverage for the S2 admission-STAGING data layer (issue #292 slice S2): `recordAdmittedEpic`
// and `recordAdmittedPlanDep`, the FK-free twins the set/batch door persists into instead of the
// durable `plans` / `plan_deps` graph. Driven against the same minimal in-memory data layer style as
// app/planDeps.test.ts. The edge writer shares `insertEdgeIdempotent` with `recordPlanDep`, so these
// pin the staging-specific surface: per-table isolation, epic idempotency on `plan_key`, and that a
// self-edge is still rejected.
import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { recordAdmittedEpic, recordAdmittedPlanDep } from "./plan.ts";

/** Minimal in-memory data layer with per-name tables (so `admitted_epics` and `admitted_plan_deps`
 * stay isolated), matching the equality-filtered `find` / append `insert` / `get`-first style. */
function memData() {
  const tables = new Map<string, any[]>();
  const rowsOf = (name: string) => tables.get(name) ?? (tables.set(name, []), tables.get(name)!);
  return {
    tables,
    data: {
      // The atomic steward-opt-in CAS writes (PR #1371 review), applied with their SQL guards.
      open: () => ({
        exec: (sql: string, params: any[]) => {
          if (!/^UPDATE "admitted_epics" SET /.test(sql)) throw new Error(`unhandled sql: ${sql}`);
          const row = rowsOf("admitted_epics").find((r) => r.plan_key === params[0]);
          if (!row) return Promise.resolve({ changed: 0 });
          const src = row.auto_resolve_escalations_source ?? "explicit";
          if (/"auto_resolve_escalations" <> 1/.test(sql) && row.auto_resolve_escalations === 1) return Promise.resolve({ changed: 0 });
          if (/"auto_resolve_escalations" = 0 AND/.test(sql) && row.auto_resolve_escalations !== 0) return Promise.resolve({ changed: 0 });
          if (/"auto_resolve_escalations_source" = 'default'$/.test(sql) && src !== "default") return Promise.resolve({ changed: 0 });
          if (/SET "auto_resolve_escalations" = 1/.test(sql)) row.auto_resolve_escalations = 1;
          if (/SET .*"auto_resolve_escalations_source" = 'explicit'.* WHERE/.test(sql)) row.auto_resolve_escalations_source = "explicit";
          return Promise.resolve({ changed: 1 });
        },
      }),
      table: (name: string, key: string) => {
        const rows = rowsOf(name);
        return {
          get: (k: any) => Promise.resolve(rows.find((r) => r[key] === k) ?? null),
          find: (q: any) =>
            Promise.resolve(rows.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
          insert: (r: any) => {
            // Enforce the PRIMARY KEY (plan_key) uniqueness the real SQLite table has, so the
            // concurrent-insert race path (a colliding second insert throws) is exercisable.
            if (rows.some((x) => x[key] === r[key])) {
              return Promise.reject(new Error(`UNIQUE constraint failed: ${name}.${key}`));
            }
            rows.push(r);
            return Promise.resolve(r);
          },
          update: (k: any, patch: any) => {
            const i = rows.findIndex((r) => r[key] === k);
            if (i === -1) return Promise.resolve({ changed: 0 });
            rows[i] = { ...rows[i], ...patch };
            return Promise.resolve({ changed: 1 });
          },
        };
      },
    } as any,
  };
}

const EPIC = {
  plan_key: "owner/repo#1",
  repo: "owner/repo",
  issue_number: 1,
  issue_url: "https://github.com/owner/repo/issues/1",
  base_branch: "epic/a",
};

test("recordAdmittedEpic stages an epic with a stamped created_at", async () => {
  const { data, tables } = memData();
  const row = await recordAdmittedEpic(data, EPIC);
  assertEquals(tables.get("admitted_epics")!.length, 1);
  assertEquals(row.plan_key, "owner/repo#1");
  assertEquals(row.base_branch, "epic/a");
  assertEquals(typeof row.created_at, "string");
  assertEquals(row.created_at.length > 0, true);
});

test("recordAdmittedEpic is idempotent on plan_key (no second row, existing wins)", async () => {
  const { data, tables } = memData();
  const first = await recordAdmittedEpic(data, EPIC);
  const again = await recordAdmittedEpic(data, { ...EPIC, base_branch: "epic/ignored-on-dupe" });
  assertEquals(tables.get("admitted_epics")!.length, 1);
  assertEquals(again.created_at, first.created_at);
  assertEquals(again.base_branch, "epic/a"); // the existing staged row is returned, not overwritten
});

test("recordAdmittedEpic widens the staged escalation opt-in monotonically on an idempotent retry", async () => {
  const { data, tables } = memData();
  // Stage the epic OPTED OUT (the caller omitted the flag → 0), as a crashed-before-lowering request
  // would leave it.
  const first = await recordAdmittedEpic(data, EPIC);
  assertEquals(first.auto_resolve_escalations, 0, "an omitted opt-in stages as 0 (opted out)");
  // Retry the SAME admission now opting in: the staged row must WIDEN to opted-in (issue #889 review),
  // not stay opted out — otherwise the epic starts opted out despite the caller's opt-in.
  const retried = await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: true });
  assertEquals(tables.get("admitted_epics")!.length, 1, "still one staged row (idempotent)");
  assertEquals(retried.auto_resolve_escalations, 1, "the retry widened the staged opt-in to 1");
  assertEquals(retried.created_at, first.created_at, "the original staged row is preserved");
  assertEquals(tables.get("admitted_epics")![0].auto_resolve_escalations, 1, "the widening is persisted");
});

test("recordAdmittedEpic never narrows an opted-in staged row back to opted-out", async () => {
  const { data, tables } = memData();
  await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: true });
  // A retry that omits (or explicitly clears) the flag must NOT narrow the staged opt-in back to 0 —
  // the flag is monotonic (mirrors submitPr's live-loop adoption, service.ts).
  const retried = await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: false });
  assertEquals(retried.auto_resolve_escalations, 1, "an opted-in staged row is never narrowed to 0");
  assertEquals(tables.get("admitted_epics")![0].auto_resolve_escalations, 1);
});

test("recordAdmittedEpic applies the monotonic widening on the concurrent-insert race path", async () => {
  // Simulate the race the reviewer cited (issue #889): an opted-OUT admission's insert WINS, so by
  // the time the opted-IN caller runs, the row already exists — but the opted-in caller's initial
  // `get` raced ahead of that commit and observed NO row, so it proceeds to `insert`, collides on the
  // PRIMARY KEY, and lands in the catch path. The catch must apply the SAME 0→1 widening before
  // returning the raced row, or the opt-in is silently lost.
  const { data, tables } = memData();
  // The winning racer commits its opted-out row directly (as its own successful insert).
  await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: false });
  assertEquals(tables.get("admitted_epics")![0].auto_resolve_escalations, 0, "the racer staged opted-out");

  // Force the opted-in caller's FIRST `get` to miss (the race window: it read before the racer's
  // commit became visible); the catch-path re-read then sees the committed row.
  const realTable = (data as any).table;
  let missOnce = true;
  (data as any).table = (name: string, key: string) => {
    const t = realTable(name, key);
    if (name !== "admitted_epics") return t;
    return {
      ...t,
      get: (k: any) => (missOnce ? ((missOnce = false), Promise.resolve(null)) : t.get(k)),
    };
  };

  // The opted-in caller: get misses → insert collides (mock enforces PK uniqueness) → catch path.
  const raced = await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: true });
  assertEquals(raced.auto_resolve_escalations, 1, "the catch path widens the raced opted-out row to 1");
  assertEquals(
    tables.get("admitted_epics")!.find((r) => r.plan_key === EPIC.plan_key)!.auto_resolve_escalations,
    1,
    "the widening is persisted on the raced row",
  );
  assertEquals(tables.get("admitted_epics")!.length, 1, "still exactly one staged row (no duplicate)");
});

test("recordAdmittedPlanDep stages an edge and stays out of plan_deps", async () => {
  const { data, tables } = memData();
  await recordAdmittedPlanDep(data, {
    plan_key: "owner/repo#2",
    depends_on_plan_key: "owner/repo#1",
    package: "@nanobpm/p",
    capability_ref: "owner/repo#1",
  });
  assertEquals(tables.get("admitted_plan_deps")!.length, 1);
  assertEquals(tables.get("plan_deps") ?? [], []); // never touches the durable graph
});

test("recordAdmittedPlanDep is idempotent on a duplicate edge (no second row)", async () => {
  const { data, tables } = memData();
  const edge = {
    plan_key: "owner/repo#2",
    depends_on_plan_key: "owner/repo#1",
    package: "@nanobpm/p",
    capability_ref: "owner/repo#1",
  };
  await recordAdmittedPlanDep(data, edge);
  await recordAdmittedPlanDep(data, { ...edge, package: "@nanobpm/ignored-on-dupe" });
  assertEquals(tables.get("admitted_plan_deps")!.length, 1);
});

test("recordAdmittedPlanDep rejects a self-edge", async () => {
  const { data, tables } = memData();
  await assertRejects(() =>
    recordAdmittedPlanDep(data, {
      plan_key: "owner/repo#1",
      depends_on_plan_key: "owner/repo#1",
      package: "@nanobpm/p",
      capability_ref: "owner/repo#1",
    }),
  );
  assertEquals(tables.get("admitted_plan_deps") ?? [], []);
});

test("recordAdmittedEpic: an explicit opt-out survives a resubmission that takes the project default (issue #1357)", async () => {
  const { data, tables } = memData();
  await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: false, auto_resolve_escalations_source: "explicit" });
  const row = await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: true, auto_resolve_escalations_source: "default" });
  assertEquals(row.auto_resolve_escalations, 0);
  assertEquals(tables.get("admitted_epics")![0].auto_resolve_escalations, 0);
});

// PR #1371 review: a same-value explicit request on a default-derived staged row records explicit
// provenance, so a later omitted-field retry with the default enabled cannot override the opt-out.
test("recordAdmittedEpic promotes a default-derived staged row to explicit on a same-value explicit retry", async () => {
  const { data, tables } = memData();
  await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: false, auto_resolve_escalations_source: "default" });
  const retried = await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: false, auto_resolve_escalations_source: "explicit" });
  assertEquals(retried.auto_resolve_escalations_source, "explicit");
  assertEquals(tables.get("admitted_epics")![0].auto_resolve_escalations_source, "explicit");
  // A later default-derived opt-in no longer widens the explicit opt-out.
  const later = await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: true, auto_resolve_escalations_source: "default" });
  assertEquals(later.auto_resolve_escalations, 0);
});

// PR #1371 review: concurrent admissions of one epic both read a staged 0/default row. Each write
// re-checks its preconditions atomically, so a stale default-on request cannot overwrite an explicit
// opt-out recorded in between, nor relabel an explicit opt-in as `default`.
test("recordAdmittedEpic: a stale default-on admission cannot override a concurrent explicit opt-out", async () => {
  const { data, tables } = memData();
  await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: false, auto_resolve_escalations_source: "default" });
  // Interleave: the default-on request's read returns 0/default, then the explicit-false request commits.
  const racing: any = {
    ...data,
    table: (name: string, key: string) => {
      const t = data.table(name, key);
      let first = true;
      return {
        ...t,
        get: async (k: any) => {
          const r = await t.get(k);
          if (first) {
            first = false;
            await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: false, auto_resolve_escalations_source: "explicit" });
          }
          return r;
        },
      };
    },
  };
  const row = await recordAdmittedEpic(racing, { ...EPIC, autoResolveEscalations: true, auto_resolve_escalations_source: "default" });
  assertEquals(row.auto_resolve_escalations, 0);
  assertEquals(tables.get("admitted_epics")![0].auto_resolve_escalations, 0);
  assertEquals(tables.get("admitted_epics")![0].auto_resolve_escalations_source, "explicit");
});

test("recordAdmittedEpic: concurrent explicit-true and default-on admissions keep explicit provenance in either order", async () => {
  for (const order of ["explicit-first", "default-first"]) {
    const { data, tables } = memData();
    await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: false, auto_resolve_escalations_source: "default" });
    const explicit = () => recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: true, auto_resolve_escalations_source: "explicit" });
    const deflt = () => recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: true, auto_resolve_escalations_source: "default" });
    if (order === "explicit-first") {
      await explicit();
      await deflt();
    } else {
      await deflt();
      await explicit();
    }
    assertEquals(tables.get("admitted_epics")![0].auto_resolve_escalations, 1, order);
    assertEquals(tables.get("admitted_epics")![0].auto_resolve_escalations_source, "explicit", order);
  }
});

// Issue #895 regression (review): the encoder must be a STRICT `=== true` check, not truthiness. A
// runtime non-boolean (an untyped JSON caller) must stage 0 on insert and never widen an opted-out row.
for (const bogus of [1, 2, "true", Number.NaN, {}, "1"]) {
  test(`recordAdmittedEpic fails closed on non-boolean opt-in ${JSON.stringify(bogus)}`, async () => {
    const { data, tables } = memData();
    const inserted = await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: bogus } as any);
    assertEquals(inserted.auto_resolve_escalations, 0, "a non-boolean opt-in stages 0 on insert");
    const retried = await recordAdmittedEpic(data, { ...EPIC, autoResolveEscalations: bogus } as any);
    assertEquals(retried.auto_resolve_escalations, 0, "a non-boolean retry cannot widen an opted-out row");
    assertEquals(tables.get("admitted_epics")![0].auto_resolve_escalations, 0);
  });
}
