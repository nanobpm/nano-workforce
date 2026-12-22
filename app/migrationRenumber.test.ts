import test from "node:test";
import { planMigrationRenumber, rewriteMigrationReferences } from "./migrationRenumber.ts";
import { assertEquals, assertThrows } from "#test-assert";

test("the branch's own migration moves off a prefix the base brought in", () => {
  const base = ["286_a.sql", "287_main_took_it.sql"];
  const branch = ["286_a.sql", "287_main_took_it.sql", "287_mine.sql"];
  assertEquals(planMigrationRenumber(base, branch), [{ from: "287_mine.sql", to: "288_mine.sql" }]);
});

test("a migration already on the base is never renumbered", () => {
  const base = ["287_x.sql", "288_y.sql"];
  assertEquals(planMigrationRenumber(base, ["287_x.sql", "288_y.sql"]), []);
});

test("no collision means no renames", () => {
  assertEquals(planMigrationRenumber(["286_a.sql"], ["286_a.sql", "287_mine.sql"]), []);
});

test("several own migrations keep their relative order above every used prefix", () => {
  const base = ["287_b.sql", "288_c.sql", "289_d.sql"];
  const branch = [...base, "287_one.sql", "288_two.sql"];
  assertEquals(planMigrationRenumber(base, branch), [
    { from: "287_one.sql", to: "290_one.sql" },
    { from: "288_two.sql", to: "291_two.sql" },
  ]);
});

test("a non-colliding own migration keeps its prefix and the renumbered one goes above it", () => {
  const base = ["287_b.sql"];
  const branch = ["287_b.sql", "287_one.sql", "288_two.sql"];
  assertEquals(planMigrationRenumber(base, branch), [{ from: "287_one.sql", to: "289_one.sql" }]);
});

test("running out of 3-digit prefixes throws", () => {
  assertThrows(() => planMigrationRenumber(["999_z.sql"], ["999_z.sql", "999_mine.sql"]));
});

test("references to the old filename and stem are rewritten", () => {
  const renames = [{ from: "287_mine.sql", to: "288_mine.sql" }];
  assertEquals(
    rewriteMigrationReferences("see db/migrations/287_mine.sql and `287_mine`; 287_other stays", renames),
    "see db/migrations/288_mine.sql and `288_mine`; 287_other stays",
  );
});
