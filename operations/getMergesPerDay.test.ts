// Tests for GET /app/api/merges-per-day → operation `getMergesPerDay` (issue #364): merges are bucketed
// by the VIEWER's IANA zone (urban's validated `viewerTimeZone`, nano-ide#705), not the host zone.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { noopLog } from "../test/log.ts";
import handler from "./getMergesPerDay.ts";

function app(): AppApi {
  const raw = new DatabaseSync(":memory:");
  raw.exec("CREATE TABLE merges (id INTEGER PRIMARY KEY, pr_key TEXT NOT NULL, outcome TEXT NOT NULL, at TEXT NOT NULL)");
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as string[])),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as string[])),
  };
  // 2026-03-10T09:30Z is 2026-03-10 on Kiritimati (UTC+14 → 23:30) and 2026-03-09 on Pago Pago
  // (UTC-11 → 22:30 the day before); 2026-03-10T11:00Z is 2026-03-11 / 2026-03-10 respectively.
  const ins = (pr: string, outcome: string, at: string) =>
    db.run("INSERT INTO merges (pr_key, outcome, at) VALUES (?, ?, ?)", [pr, outcome, at]);
  ins("o/r#1", "merged", "2026-03-10T09:30:00.000Z");
  ins("o/r#2", "merged", "2026-03-10T11:00:00.000Z");
  ins("o/r#3", "queued", "2026-03-10T11:00:00.000Z");
  return { log: noopLog(), data: { source: () => ({ db }) } } as unknown as AppApi;
}

function input(viewerTimeZone: string) {
  return {
    req: { method: "GET", path: "/app/api/merges-per-day", query: new URLSearchParams(), headers: new Headers(), text: async () => "" } as never,
    params: {},
    query: {},
    body: undefined,
    viewerTimeZone,
  };
}

type Body = { timeZone: string; rows: Array<{ day: string; merged: number; cumulative: number }> };

for (const [zone, expected] of [
  ["Pacific/Kiritimati", [{ day: "2026-03-10", merged: 1, cumulative: 1 }, { day: "2026-03-11", merged: 1, cumulative: 2 }]],
  ["Pacific/Pago_Pago", [{ day: "2026-03-09", merged: 1, cumulative: 1 }, { day: "2026-03-10", merged: 1, cumulative: 2 }]],
] as const) {
  test(`getMergesPerDay buckets merged PRs by the viewer zone ${zone}`, async () => {
    const res = (await handler(input(zone) as never, app())) as { status: number; body: Body };
    assertEquals(res.status, 200);
    assertEquals(res.body.timeZone, zone);
    assertEquals(
      res.body.rows.map(({ day, merged, cumulative }) => ({ day, merged, cumulative })),
      expected.map((r) => ({ ...r })),
    );
  });
}
