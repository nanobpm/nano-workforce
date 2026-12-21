// #1768 review: live-owner lookups must resolve stored plan/run keys case-insensitively and fail
// closed (throw → unknown) on an ambiguous match, never guess or miss a differently cased owner.
import { test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { assert } from "#test-assert";
import { hasLiveRun, resolveKeyNocase } from "./followUps.ts";

function fake(stored: string[]): { data: DataLayer; sql: string[] } {
  const sql: string[] = [];
  const db = {
    all: (q: string, params: unknown[]) => {
      sql.push(q);
      const k = String(params[0]).toLowerCase();
      return stored.filter((s) => s.toLowerCase() === k).slice(0, 2).map((s) => ({ k: s }));
    },
  };
  // biome-ignore lint/suspicious/noExplicitAny: minimal DataLayer stub
  const data: any = { source: () => ({ db }) };
  return { data, sql };
}

test("resolves a differently cased stored key", () => {
  for (const [table, col] of [["plans", "plan_key"], ["feature_runs", "feature_key"]] as const) {
    const { data, sql } = fake(["O/R#969"]);
    assert(resolveKeyNocase(data, table, col, "o/r#969") === "O/R#969");
    assert(sql[0]?.includes("COLLATE NOCASE"), sql[0]);
  }
});

test("absent key resolves to undefined", () => {
  assert(resolveKeyNocase(fake(["O/R#1"]).data, "plans", "plan_key", "o/r#2") === undefined);
});

test("ambiguous case-insensitive match throws (fail closed)", () => {
  let threw = false;
  try {
    resolveKeyNocase(fake(["O/R#1", "o/r#1"]).data, "feature_runs", "feature_key", "o/R#1");
  } catch {
    threw = true;
  }
  assert(threw);
});

test("hasLiveRun treats an ambiguous owner key as unknown (live) instead of rejecting", async () => {
  const live = await hasLiveRun(fake(["O/R#1", "o/r#1"]).data, "o/R#1");
  assert(live === true);
});
