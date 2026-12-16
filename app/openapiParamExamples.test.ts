// Guard (issue #1053): every free-form string query/path parameter in `openapi.yaml` carries an
// `example` (so d8ctl / agents see the expected format) unless its set is closed and declared as an
// `enum`. Token/credential parameters are exempt — an example credential is noise.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { assertEquals } from "#test-assert";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EXEMPT_NAMES = new Set(["token"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Returns `METHOD path name` for each free-form string parameter lacking both `example` and `enum`. */
export function missingExamples(spec: unknown): string[] {
  const out: string[] = [];
  const paths = isRecord(spec) && isRecord(spec.paths) ? spec.paths : {};
  for (const [path, ops] of Object.entries(paths)) {
    if (!isRecord(ops)) continue;
    for (const [method, op] of Object.entries(ops)) {
      if (!isRecord(op) || !Array.isArray(op.parameters)) continue;
      for (const p of op.parameters) {
        if (!isRecord(p) || (p.in !== "query" && p.in !== "path")) continue;
        const name = String(p.name);
        if (EXEMPT_NAMES.has(name)) continue;
        const schema = isRecord(p.schema) ? p.schema : {};
        const leaf = schema.type === "array" && isRecord(schema.items) ? schema.items : schema;
        if (leaf.type !== "string" || "enum" in leaf) continue;
        const isArray = schema.type === "array";
        // An example must match its schema's shape: an array param needs an array example (or a
        // scalar `items.example`); a scalar param must not carry an array example.
        const shapeOk = (ex: unknown): boolean => (isArray ? Array.isArray(ex) : !Array.isArray(ex));
        if ("example" in p && !shapeOk(p.example)) {
          out.push(`${method.toUpperCase()} ${path} ${name} (example shape mismatch)`);
          continue;
        }
        if ("example" in schema && !shapeOk(schema.example)) {
          out.push(`${method.toUpperCase()} ${path} ${name} (example shape mismatch)`);
          continue;
        }
        if ("example" in p || "examples" in p || "example" in schema) continue;
        if (isArray && "example" in leaf && !Array.isArray(leaf.example)) continue;
        out.push(`${method.toUpperCase()} ${path} ${name}`);
      }
    }
  }
  return out;
}

test("missingExamples flags a bare string param and accepts example/enum", () => {
  const spec = {
    paths: {
      "/x": {
        get: {
          parameters: [
            { name: "a", in: "query", schema: { type: "string" } },
            { name: "b", in: "query", example: "o/r#1", schema: { type: "string" } },
            { name: "c", in: "query", schema: { type: "array", items: { type: "string", enum: ["x"] } } },
            { name: "token", in: "query", schema: { type: "string" } },
            { name: "n", in: "query", schema: { type: "integer" } },
            { name: "d", in: "query", example: "o/r", schema: { type: "array", items: { type: "string" } } },
            { name: "e", in: "query", example: ["o/r"], schema: { type: "array", items: { type: "string" } } },
            { name: "f", in: "query", schema: { type: "array", items: { type: "string", example: "o/r" } } },
            { name: "g", in: "query", example: ["o/r"], schema: { type: "string" } },
          ],
        },
      },
    },
  };
  assertEquals(missingExamples(spec), [
    "GET /x a",
    "GET /x d (example shape mismatch)",
    "GET /x g (example shape mismatch)",
  ]);
});

test("every free-form string parameter in openapi.yaml has an example or enum (#1053)", () => {
  const spec: unknown = parse(readFileSync(join(ROOT, "openapi.yaml"), "utf8"));
  assertEquals(missingExamples(spec), []);
});
