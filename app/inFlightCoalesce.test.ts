import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { requestFingerprint } from "./inFlightCoalesce.ts";

test("fingerprint is key-order independent", () => {
  assertEquals(requestFingerprint({ a: 1, b: [2, { c: 3, d: 4 }] }), requestFingerprint({ b: [2, { d: 4, c: 3 }], a: 1 }));
});

test("fingerprint keeps distinct bodies distinct (__proto__ keys, non-finite numbers, -0, undefined)", () => {
  const variants: unknown[] = [
    JSON.parse('{"__proto__":{"x":1},"issue":"o/r#1"}'),
    { issue: "o/r#1" },
    { issue: "o/r#1", n: null },
    { issue: "o/r#1", n: Number.NaN },
    { issue: "o/r#1", n: Number.POSITIVE_INFINITY },
    { issue: "o/r#1", n: Number.NEGATIVE_INFINITY },
    { issue: "o/r#1", n: 0 },
    { issue: "o/r#1", n: -0 },
    { issue: "o/r#1", n: undefined },
    [null],
    [undefined],
  ];
  const fps = variants.map(requestFingerprint);
  assertEquals(new Set(fps).size, fps.length);
});
