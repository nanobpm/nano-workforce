// Guard (issue #1122): engine auth is constructed in ONE place — `app/engineAuth.ts`. A raw engine
// fetch that builds its own `Authorization` (the historical `Bearer $CAMUNDA_TOKEN` per call site)
// silently 401s under Basic/OAuth, so any reintroduction of that pattern fails here.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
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

function files(p: string): string[] {
  const abs = join(ROOT, p);
  if (statSync(abs).isFile()) return [p];
  return readdirSync(abs).flatMap((n) => (n === "node_modules" ? [] : files(join(p, n))));
}

test("engine auth is built only in app/engineAuth.ts (no per-call engine Authorization)", () => {
  const hits: string[] = [];
  for (const f of DIRS.flatMap(files)) {
    const rel = relative(ROOT, join(ROOT, f));
    if (!rel.endsWith(".ts") || rel.endsWith(".test.ts") || ALLOW.has(rel)) continue;
    const src = readFileSync(join(ROOT, rel), "utf8");
    for (const { re, why } of BANNED) if (re.test(src)) hits.push(`${rel}: ${why}`);
  }
  assertEquals(hits, []);
});
