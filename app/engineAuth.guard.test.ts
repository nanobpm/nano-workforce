// Guard (issue #1122): engine auth is constructed in ONE place — `app/engineAuth.ts`. A raw engine
// fetch that builds its own `Authorization` (the historical `Bearer $CAMUNDA_TOKEN` per call site)
// silently 401s under Basic/OAuth, so any reintroduction of that pattern fails here. Beyond the
// historical spellings, every raw `fetch(` aimed at an engine base URL must take its headers from the
// shared provider (`engineHeaders`) — an unauthenticated engine fetch or an inline `authorization`
// header is a bypass (use `engineFetch`, which does this for you).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { assertEquals } from "#test-assert";

const ROOT = join(import.meta.dirname, "..");
const DIRS = ["app", "operations", "workers", "scripts", "main.ts"];
/** The one owner of engine auth; plus readiness.ts, whose probe credential targets arbitrary
 *  operator-declared URLs (not the engine) and is injected from a declared env contract. */
const ALLOW = new Set(["app/engineAuth.ts", "app/readiness.ts"]);

const BANNED: { re: RegExp; why: string }[] = [
  { re: /(envVar|readEnv|readEnvOr)\(\s*"CAMUNDA_TOKEN"|process\.env\.CAMUNDA_TOKEN/, why: "read CAMUNDA_TOKEN outside engineAuth.ts" },
  { re: /restAddress: string; token/, why: "engine REST context carrying a raw token (use EngineRest.auth)" },
  { re: /\bengineToken\b/, why: "per-call engine token (use engineHeaders/engineFetch)" },
  { re: /headers\.authorization\s*=/, why: "hand-built authorization header (use engineHeaders/engineFetch)" },
  { re: /httpC8RestReader\(\{[^}]*\btoken\s*:/, why: "C8 REST reader with its own bearer (pass fetch: engineFetch)" },
];

/** A raw (non-`engineFetch`) fetch whose URL starts from an engine base. */
const ENGINE_FETCH = /(?<![\w.])fetch\(\s*`\$\{(base|ENGINE_BASE|restAddress|engineRest\.restAddress|rest)\b/g;

/** A per-request provider call that must appear in EACH engine fetch's own init (a provider call
 *  elsewhere in the file must not vouch for an unrelated fetch). */
const ENGINE_HEADER_CALL = /\b(engineHeaders|resolveEngineHeaders|engineRequestHeaders)\(/;

/** Pure: the engine-auth bypasses in one source file. */
export function engineAuthBypasses(rel: string, src: string): string[] {
  const hits: string[] = [];
  for (const { re, why } of BANNED) if (re.test(src)) hits.push(`${rel}: ${why}`);
  for (const m of src.matchAll(ENGINE_FETCH)) {
    const line = src.slice(0, m.index).split("\n").length;
    const call = src.slice(m.index, m.index + 600);
    const init = call.slice(0, call.search(/\n\s*\}\);?\s*\n|\)\s*;/) + 1 || call.length);
    if (/authorization\s*['"]?\s*:/i.test(init)) hits.push(`${rel}:${line}: inline authorization on an engine fetch`);
    else if (!/\bheaders\b/.test(init)) hits.push(`${rel}:${line}: unauthenticated engine fetch (use engineFetch)`);
    else if (!ENGINE_HEADER_CALL.test(init)) hits.push(`${rel}:${line}: engine fetch headers not from engineHeaders`);
  }
  return hits;
}

function files(p: string): string[] {
  const abs = join(ROOT, p);
  if (statSync(abs).isFile()) return [p];
  return readdirSync(abs).flatMap((n) => (n === "node_modules" ? [] : files(join(p, n))));
}

test("engine auth is built only in app/engineAuth.ts (no per-call engine Authorization)", () => {
  const hits: string[] = [];
  for (const f of DIRS.flatMap(files)) {
    // POSIX-normalise so the ALLOW set matches on Windows too (relative() yields `\` there).
    const rel = relative(ROOT, join(ROOT, f)).split(sep).join("/");
    if (!rel.endsWith(".ts") || rel.endsWith(".test.ts") || ALLOW.has(rel)) continue;
    hits.push(...engineAuthBypasses(rel, readFileSync(join(ROOT, f), "utf8")));
  }
  assertEquals(hits, []);
});

test("the guard catches an unauthenticated engine fetch and an inline authorization header", () => {
  const unauth = 'const r = await fetch(`${base}/jobs/search`, {\n  method: "POST",\n  body: "{}",\n});\n';
  assertEquals(engineAuthBypasses("x.ts", unauth), ["x.ts:1: unauthenticated engine fetch (use engineFetch)"]);
  const inline =
    'const r = await fetch(`${ENGINE_BASE}/jobs/1`, {\n  headers: { authorization: `Basic ${x}` },\n});\n';
  assertEquals(engineAuthBypasses("x.ts", inline), ["x.ts:1: inline authorization on an engine fetch"]);
  const noProvider = "const r = await fetch(`${base}/x`, { headers: h });\n";
  assertEquals(engineAuthBypasses("x.ts", noProvider), ["x.ts:1: engine fetch headers not from engineHeaders"]);
  const ok = 'const r = await fetch(`${base}/x`, { method: "POST", headers: await engineHeaders() });\n';
  assertEquals(engineAuthBypasses("x.ts", ok), []);
  const perRequest =
    "const h = engineHeaderSource();\nconst r = await fetch(`${base}/x`, { headers: await resolveEngineHeaders(h) });\n";
  assertEquals(engineAuthBypasses("x.ts", perRequest), []);
  // A provider call elsewhere in the file must not vouch for an unrelated fetch with `headers: {}`.
  const mixed =
    "const a = await fetch(`${base}/a`, { headers: await engineHeaders() });\nconst b = await fetch(`${base}/b`, { headers: {} });\n";
  assertEquals(engineAuthBypasses("x.ts", mixed), ["x.ts:2: engine fetch headers not from engineHeaders"]);
});

// Issue #1197: the lazy fallback must use the ONE resolver, never a hardcoded engine address.
test("engineAuth.ts has no hardcoded localhost:8080 engine address", () => {
  const src = readFileSync(join(ROOT, "app", "engineAuth.ts"), "utf8");
  assertEquals(src.includes("localhost:8080"), false);
  assertEquals(src.includes("resolveEngineAddress()"), true);
});
