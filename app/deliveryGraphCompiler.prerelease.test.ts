// includePrereleases is part of a wait node's match identity (issue #1518 review): `true` must fork the
// rendered doc (and so semanticBpmn/digest) from false/omitted, while false and omission stay equivalent.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { nodeDisplay } from "./deliveryGraphCompiler.ts";

const doc = (match: Record<string, unknown>): string =>
  nodeDisplay({ id: "gate", kind: "wait", wait: { kind: "capability", target: "o/r", match: { capabilityRef: "o/r#1", ...match } } }).documentation;

test("includePrereleases: true forks the wait identity; false/omitted/non-true are one identity", () => {
  const omitted = doc({});
  assert(doc({ includePrereleases: true }) !== omitted, "true differs from omitted");
  assert(doc({ includePrereleases: true }).includes("includePrereleases=true"));
  assertEquals(doc({ includePrereleases: " TRUE " }), doc({ includePrereleases: true }));
  assertEquals(doc({ includePrereleases: false }), omitted);
  assertEquals(doc({ includePrereleases: "false" }), omitted);
  assertEquals(doc({ includePrereleases: "yes" }), omitted);
});
