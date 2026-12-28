// Issue #2041: who may decide about a held run that the app has no row for.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { heldRunRepos } from "./resolveRestoreHold.ts";

const app = (vars: Record<string, unknown>): AppApi => {
  const engine = { searchVariables: async ({ name }: { name: string }) => (name in vars ? [{ name, value: JSON.stringify(vars[name]) }] : []) };
  // No tracked row anywhere: the run started after the backup.
  return { engine, data: { table: () => ({ findOne: async () => undefined }) } } as unknown as AppApi;
};

test("a delivery graph without a row is checked against every repository it works on, not its repo variable", async () => {
  const holds = [{ process_key: "1", process_id: "delivery-graph-abc" }];
  const nodeInputs = { a: { lock: { repo: "acme/api" } }, b: { lock: { repo: "acme/web" } } };
  assert.deepEqual((await heldRunRepos(app({ repo: "acme/api", nodeInputs }), "1", holds))?.sort(), ["acme/api", "acme/web"]);
  assert.equal(await heldRunRepos(app({ repo: "acme/api" }), "1", holds), undefined, "an unreadable graph is refused");
});

test("another run without a row is checked against its own repository", async () => {
  assert.deepEqual(await heldRunRepos(app({ repo: "acme/api" }), "1", [{ process_key: "1", process_id: "friction-sweep" }]), ["acme/api"]);
});
