import assert from "node:assert/strict";
import { test } from "node:test";
import { isMissing, MissingRequiredVariableError, requireVariables } from "./requiredVariables.ts";

test("isMissing treats absent, null and blank as missing", () => {
  assert.equal(isMissing(undefined), true);
  assert.equal(isMissing(null), true);
  assert.equal(isMissing("  "), true);
  assert.equal(isMissing("x"), false);
  assert.equal(isMissing(0), false);
});

test("requireVariables throws a named error for the first missing variable", () => {
  assert.throws(
    () => requireVariables("pr.x", { a: "1", b: null }, ["a", "b"]),
    (e: unknown) =>
      e instanceof MissingRequiredVariableError &&
      e.variable === "b" &&
      e.message === "pr.x: required variable `b` missing; engine returned null",
  );
  assert.throws(() => requireVariables("pr.x", {}, ["a"]), /`a` missing; engine returned absent/);
  requireVariables("pr.x", { a: "ok" }, ["a"]);
});

// Issue #1369: the merge loop is checked for `prKey` at start — a null key fails fast with an error
// naming the run, before any persist (the data layer) or engine start (correlation) is touched.
test("startMerge with a null prKey fails fast, naming the run, before any persist or engine call", async () => {
  const { startMerge } = await import("./prSubmit.ts");
  const touched: string[] = [];
  const data = new Proxy({}, { get: (_t, p) => { touched.push(`data.${String(p)}`); return () => { throw new Error("touched"); }; } });
  const engine = new Proxy({}, { get: (_t, p) => { touched.push(`engine.${String(p)}`); return () => { throw new Error("touched"); }; } });
  await assert.rejects(
    startMerge(data as never, engine as never, { repo: "o/r", number: 9, url: "u", prKey: null as never, round: 2 }),
    (e: unknown) => e instanceof MissingRequiredVariableError && /startMerge\(o\/r#9, round 2\).*`prKey` missing/.test(e.message),
  );
  assert.deepEqual(touched, []);
});
