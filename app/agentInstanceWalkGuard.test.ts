// Guard (issue #1491): no production code may walk the engine's agent instances without a filter.
// An unfiltered `paginate` over `searchAgentInstancesPage` read all ~22k instances (~20 KB each) on
// every friction collect and pinned the gateway. Every agent-instance search call site must pass a
// server-side `filter`, and agent instances must never be walked through the generic `paginate`.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

const ROOTS = ["app", "workers", "operations", "actions", "main.ts"];
const SKIP = new Set(["node_modules", "nano-generated"]);

function sources(path: string): string[] {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    return [];
  }
  if (st.isFile()) return path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.endsWith(".e2e.ts") ? [path] : [];
  return readdirSync(path).flatMap((name) => (SKIP.has(name) ? [] : sources(join(path, name))));
}

/** The argument text of each `name(` (or, with `member`, `.name(`) call in `src` (balanced parens). */
export function callArgs(src: string, name: string, member = false): string[] {
  const out: string[] = [];
  const re = new RegExp(`${member ? "\\." : "\\b"}${name}\\s*\\(`, "g");
  for (let m = re.exec(src); m; m = re.exec(src)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const begin = i;
    for (; i < src.length && depth > 0; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")") depth--;
    }
    out.push(src.slice(begin, i - 1));
  }
  return out;
}

/** Violations in one source text: an agent-instance search without a filter, or a `paginate` over one. */
export function agentInstanceWalkViolations(src: string): string[] {
  const bad: string[] = [];
  for (const args of callArgs(src, "paginate")) {
    if (/searchAgentInstances/.test(args)) bad.push(`paginate over agent instances: ${args.slice(0, 80)}`);
  }
  for (const args of callArgs(src, "searchAgentInstancesPage", true)) {
    if (!/\bfilter\b/.test(args)) bad.push(`searchAgentInstancesPage without a filter: ${args.slice(0, 80)}`);
  }
  for (const args of callArgs(src, "searchAgentInstances", true)) {
    if (args.trim() === "" || /^\{\s*\}$/.test(args.trim())) bad.push("searchAgentInstances without a filter");
  }
  return bad;
}

test("the guard flags an unfiltered agent-instance walk", () => {
  assert.equal(agentInstanceWalkViolations("paginate((p) => engine.searchAgentInstancesPage({ page: p }), {})").length, 2);
  assert.equal(agentInstanceWalkViolations("engine.searchAgentInstances()").length, 1);
  assert.equal(agentInstanceWalkViolations("engine.searchAgentInstancesPage({ filter, page })").length, 0);
});

test("no production code walks agent instances without a filter (#1491)", () => {
  const offenders: string[] = [];
  for (const file of ROOTS.flatMap(sources)) {
    const src = readFileSync(file, "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const v of agentInstanceWalkViolations(src)) offenders.push(`${file}: ${v}`);
  }
  assert.deepEqual(offenders, []);
});
