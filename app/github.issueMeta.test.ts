// Issue #1723: the ONE start-time issue read parses title, body and label names from one payload.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { parseIssueMeta } from "./github.ts";

test("parseIssueMeta reads title, body and label names (REST and gh shapes alike)", () => {
  assertEquals(parseIssueMeta({ title: "T", body: "B", labels: [{ name: "size:large" }, { id: 1 }, "x"] }), {
    title: "T",
    body: "B",
    labels: ["size:large"],
  });
});

test("parseIssueMeta tolerates missing fields and rejects non-objects", () => {
  assertEquals(parseIssueMeta({}), { title: null, body: null, labels: [] });
  assertEquals(parseIssueMeta({ title: 3, body: null, labels: "nope" }), { title: null, body: null, labels: [] });
  assertEquals(parseIssueMeta(null), null);
  assertEquals(parseIssueMeta("x"), null);
});
