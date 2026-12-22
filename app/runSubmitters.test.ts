// Issue #1189 review: run attribution keys — delivery run keys are opaque and case-sensitive, GitHub
// references are case-insensitive — and a PR's attribution follows its live stage instance.
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { rebindSubmitter, recordSubmitter, recordedOwnership, submitterOf } from "./identity.ts";

function fakeData(): DataLayer {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../db/migrations/288_run_submitters.sql", import.meta.url), "utf8"));
  const layer = {
    source: () => ({
      db: {
        run: (sql: string, params: unknown[]) => db.prepare(sql).run(...(params as never[])),
        all: (sql: string, params: unknown[]) => db.prepare(sql).all(...(params as never[])),
      },
    }),
  };
  return layer as unknown as DataLayer;
}

const owner = (who: string) => ({ submittedBy: who, escalationAssignee: who, escalationCandidateGroup: "operators" });

test("delivery run keys differing only in case keep separate attribution rows", async () => {
  const data = fakeData();
  await recordSubmitter(data, { kind: "delivery", subjectKey: "Release-A", processKey: "1" }, owner("alice"));
  await recordSubmitter(data, { kind: "delivery", subjectKey: "release-a", processKey: "2" }, owner("bob"));
  assertEquals(submitterOf(data, { kind: "delivery", subjectKey: "Release-A", processKey: "1" }), "alice");
  assertEquals(submitterOf(data, { kind: "delivery", subjectKey: "release-a", processKey: "2" }), "bob");
});

test("GitHub references are still case-insensitive", async () => {
  const data = fakeData();
  await recordSubmitter(data, { kind: "pr", subjectKey: "Acme/Api#3", processKey: "1" }, owner("alice"));
  assertEquals(submitterOf(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "1" }), "alice");
});

test("a PR's attribution follows its merge-stage successor instance", async () => {
  const data = fakeData();
  await recordSubmitter(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "1" }, owner("alice"));
  await rebindSubmitter(data, { kind: "pr", subjectKey: "acme/api#3" }, "2");
  assertEquals(submitterOf(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "2" }), "alice");
  assertEquals(submitterOf(data, { kind: "pr", subjectKey: "acme/api#3", processKey: "1" }), null);
  assertEquals(recordedOwnership(data, { kind: "pr", subjectKey: "acme/api#3" }, "acme/api").escalationAssignee, "alice");
});
