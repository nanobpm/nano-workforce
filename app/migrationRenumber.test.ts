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

test("every own migration from the first collision on moves, keeping dependency order", () => {
  const base = ["287_base.sql"];
  const branch = ["287_base.sql", "287_create_table.sql", "288_add_column.sql"];
  assertEquals(planMigrationRenumber(base, branch), [
    { from: "287_create_table.sql", to: "289_create_table.sql" },
    { from: "288_add_column.sql", to: "290_add_column.sql" },
  ]);
});

test("own migrations before the first collision keep their prefix", () => {
  const base = ["286_a.sql", "288_b.sql"];
  const branch = [...base, "287_early.sql", "288_late.sql"];
  assertEquals(planMigrationRenumber(base, branch), [{ from: "288_late.sql", to: "289_late.sql" }]);
});

/** Every destination must be free when its sequential `git mv` runs, and never a self-move. */
function assertSequentiallyApplicable(branch: readonly string[], renames: readonly { from: string; to: string }[]): void {
  const present = new Set(branch);
  for (const { from, to } of renames) {
    assertEquals(from !== to, true);
    assertEquals(present.has(to), false);
    present.delete(from);
    present.add(to);
  }
}

test("a repeated suffix never targets an occupied later branch file", () => {
  const base = ["287_base.sql"];
  const branch = [...base, "287_update_view.sql", "288_update_view.sql"];
  const plan = planMigrationRenumber(base, branch);
  assertEquals(plan, [
    { from: "287_update_view.sql", to: "289_update_view.sql" },
    { from: "288_update_view.sql", to: "290_update_view.sql" },
  ]);
  assertSequentiallyApplicable(branch, plan);
});

test("gapped branch prefixes never produce a self-move", () => {
  const base = ["287_base.sql"];
  const branch = [...base, "287_a.sql", "290_b.sql", "288_c.sql"];
  const plan = planMigrationRenumber(base, branch);
  assertEquals(plan, [
    { from: "287_a.sql", to: "291_a.sql" },
    { from: "288_c.sql", to: "292_c.sql" },
    { from: "290_b.sql", to: "293_b.sql" },
  ]);
  assertSequentiallyApplicable(branch, plan);
});

test("an overlapping longer name is not rewritten", () => {
  const renames = [{ from: "287_pr_adjudications.sql", to: "290_pr_adjudications.sql" }];
  const text = "287_pr_adjudications.sql 287_pr_adjudications_question.sql x287_pr_adjudications";
  assertEquals(rewriteMigrationReferences(text, renames), "290_pr_adjudications.sql 287_pr_adjudications_question.sql x287_pr_adjudications");
});

test("chained renames apply in one pass", () => {
  const renames = [
    { from: "288_a.sql", to: "289_a.sql" },
    { from: "289_a.sql", to: "290_a.sql" },
  ];
  assertEquals(rewriteMigrationReferences("288_a 289_a", renames), "289_a 290_a");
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
