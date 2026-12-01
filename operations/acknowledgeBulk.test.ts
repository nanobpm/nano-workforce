// Issue #1151: the Overview "Dismiss selected" bulk door. It must be a pure iteration over the ONE
// canonical per-row acknowledge path (`acknowledgeVia` + `ACK_SURFACES`) — same per-key semantics as
// the per-row Dismiss op — never a parallel dismiss implementation.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { AppApi } from "@nanobpm/urban";
import { ACK_KINDS, ACK_SURFACES } from "../app/ackSurfaces.ts";
import { pullRequestReadModel } from "../app/pullRequestReadModel.ts";
import { noopLog } from "../test/log.ts";
import bulkHandler, { MAX_BULK_KEYS } from "./acknowledgeBulk.ts";
import prHandler from "./acknowledgePr.ts";

// biome-ignore lint/suspicious/noExplicitAny: test-only dynamic row shapes.
type Row = any;
// biome-ignore lint/suspicious/noExplicitAny: test-only op handler signature.
type Handler = (ctx: any, app: AppApi) => Promise<any>;

/** A fake app whose PR read-model VIEW is the REAL read model folded over the base `pull_requests` row. */
function memApp(seed: Row[]): { app: AppApi; rows: Row[] } {
  const rows = seed;
  const find = (id: unknown) => rows.find((r) => r.pr_key === id);
  const app = {
    data: {
      table: (n: string) =>
        n === ACK_SURFACES.pr.view
          ? {
              async get(id: unknown) {
                const r = find(id);
                return r ? { ...r, ...pullRequestReadModel.evaluate({ ...r, derived_status: r.derived_status ?? r.status }) } : undefined;
              },
            }
          : {
              async get(id: unknown) {
                return find(id);
              },
              async update(id: unknown, patch: Row) {
                const r = find(id);
                if (r) Object.assign(r, patch);
                return r ? 1 : 0;
              },
            },
    },
    log: noopLog(),
  } as unknown as AppApi;
  return { app, rows };
}

const terminal = (k: string) => ({ pr_key: k, status: "converging", derived_status: "abandoned", acknowledged_at: null });
const live = (k: string) => ({ pr_key: k, status: "converging", acknowledged_at: null });

async function call(app: AppApi, handler: Handler, body: unknown) {
  return (await handler({ req: {}, params: {}, query: {}, body }, app)) as {
    status: number;
    body: { ok: boolean; error?: string; results?: { key: string; status: number; ok: boolean }[] };
  };
}

test("acknowledgeBulk: every selected dismissable row is stamped → 200", async () => {
  const { app, rows } = memApp([terminal("o/r#1"), terminal("o/r#2"), terminal("o/r#3")]);
  const res = await call(app, bulkHandler as Handler, { kind: "pr", keys: ["o/r#1", "o/r#3"] });
  assertEquals(res.status, 200);
  assertEquals(res.body.ok, true);
  assertEquals(typeof rows[0].acknowledged_at, "string");
  assertEquals(rows[1].acknowledged_at, null, "an unselected row is untouched");
  assertEquals(typeof rows[2].acknowledged_at, "string");
});

test("acknowledgeBulk: per-key outcomes mirror the per-row op exactly (one canonical path) → 207 on a partial", async () => {
  const seed = () => [terminal("o/r#1"), live("o/r#2")];
  const keys = ["o/r#1", "o/r#2", "o/r#404"];
  const bulk = memApp(seed());
  const res = await call(bulk.app, bulkHandler as Handler, { kind: "pr", keys });
  assertEquals(res.status, 207);
  assertEquals(res.body.ok, false);

  // The per-row op over an identical store yields the same status per key.
  const single = memApp(seed());
  const expected = [];
  for (const k of keys) expected.push((await call(single.app, prHandler as Handler, { prKey: k })).status);
  assertEquals(res.body.results?.map((r) => r.status), expected);
  assertEquals(expected, [200, 409, 404]);
  assertEquals(bulk.rows[1].acknowledged_at, null, "the live row is not stamped");
});

test("acknowledgeBulk: an already-acknowledged row is an idempotent no-op inside a bulk request", async () => {
  const { app, rows } = memApp([{ ...terminal("o/r#1"), acknowledged_at: "2026-01-01T00:00:00Z" }]);
  const res = await call(app, bulkHandler as Handler, { kind: "pr", keys: ["o/r#1"] });
  assertEquals(res.status, 200);
  assertEquals(rows[0].acknowledged_at, "2026-01-01T00:00:00Z", "not re-stamped");
});

test("acknowledgeBulk: rejects a bad kind, empty/oversized/duplicate/blank keys → 400", async () => {
  const { app } = memApp([terminal("o/r#1")]);
  const bad: unknown[] = [
    undefined,
    { keys: ["o/r#1"] },
    { kind: "nope", keys: ["o/r#1"] },
    { kind: "pr" },
    { kind: "pr", keys: [] },
    { kind: "pr", keys: ["o/r#1", "o/r#1"] },
    { kind: "pr", keys: [" "] },
    { kind: "pr", keys: [1] },
    { kind: "pr", keys: Array.from({ length: MAX_BULK_KEYS + 1 }, (_, i) => `o/r#${i}`) },
  ];
  for (const body of bad) assertEquals((await call(app, bulkHandler as Handler, body)).status, 400, JSON.stringify(body)?.slice(0, 60));
});

test("ACK_SURFACES covers every bulk kind", () => {
  assertEquals(Object.keys(ACK_SURFACES).sort(), [...ACK_KINDS].sort());
});
