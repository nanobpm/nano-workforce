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
    // Path-item parameters are inherited by every operation; an operation-level parameter with the
    // same name + location overrides the inherited one (OpenAPI 3 semantics).
    const inherited = Array.isArray(ops.parameters) ? ops.parameters.filter(isRecord) : [];
    const key = (p: Record<string, unknown>): string => `${String(p.in)}:${String(p.name)}`;
    for (const [method, op] of Object.entries(ops)) {
      if (method === "parameters" || !isRecord(op)) continue;
      const own = Array.isArray(op.parameters) ? op.parameters.filter(isRecord) : [];
      const ownKeys = new Set(own.map(key));
      const params = [...inherited.filter((p) => !ownKeys.has(key(p))), ...own];
      for (const p of params) {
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

test("missingExamples includes inherited path-level params and honours operation overrides", () => {
  const spec = {
    paths: {
      "/x": {
        parameters: [
          { name: "subject", in: "path", schema: { type: "string" } },
          { name: "q", in: "query", schema: { type: "string" } },
        ],
        get: {},
        post: { parameters: [{ name: "q", in: "query", example: "v", schema: { type: "string" } }] },
      },
    },
  };
  assertEquals(missingExamples(spec), ["GET /x subject", "GET /x q", "POST /x subject"]);
});

test("openapi.yaml host examples use neutral placeholders only", () => {
  // Allowlist (not a denylist) so the test itself names no real infrastructure.
  const neutral = /^(worker-\d+|localhost|([a-z0-9-]+\.)*example\.(com|org|net))$/;
  const spec = parse(readFileSync(join(ROOT, "openapi.yaml"), "utf8"));
  const hosts: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const rec: Record<string, unknown> = Object.fromEntries(Object.entries(node));
    if (/host/i.test(String(rec.name ?? "")) && typeof rec.example === "string") hosts.push(rec.example);
    for (const v of Object.values(rec)) walk(v);
  };
  walk(spec);
  assertEquals(hosts.length > 0, true, "expected at least one host parameter example");
  assertEquals(hosts.filter((h) => !neutral.test(h)), []);
});

test("every free-form string parameter in openapi.yaml has an example or enum (#1053)", () => {
  const spec: unknown = parse(readFileSync(join(ROOT, "openapi.yaml"), "utf8"));
  assertEquals(missingExamples(spec), []);
});
