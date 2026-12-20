// Guard (issue #1674): no TOP-LEVEL-EVALUATED circular import among the poller-pass modules split
// out of app/service.ts (issue #1473, test/serviceModules.ts).
//
// The split left value-import cycles between those modules (a pass calls a helper whose module
// imports the pass back). A cycle is harmless while every cross-module binding is only read
// inside a function body (called after all modules have initialised), but the moment one module
// reads a cyclic peer's binding while it is itself being EVALUATED (a top-level `const X =
// peerFn()`, a `peerConst` spread into a module constant, `class extends Peer`) ESM hands it an
// uninitialised binding and boot throws a TDZ `ReferenceError` — or, worse, depends on import
// order. This guard fails on that whole class: for every strongly connected component of the
// value-import graph it scans each member's top-level-evaluated code for a binding imported
// from another member of the same component.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { assert, assertEquals } from "#test-assert";
import { SERVICE_PASS_MODULES } from "../test/serviceModules.ts";

type Sources = Readonly<Record<string, string>>;

/** Value imports (`import type` / all-`type` specifiers excluded) of `file`, keyed by peer module. */
function valueImports(file: string, src: string, peers: ReadonlySet<string>): Map<string, Set<string>> {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = new Map<string, Set<string>>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!spec.startsWith("./")) continue;
    const peer = spec.slice(2);
    if (!peers.has(peer)) continue;
    const clause = stmt.importClause;
    if (clause === undefined) {
      if (!out.has(peer)) out.set(peer, new Set()); // side-effect import: an edge, no bindings
      continue;
    }
    if (clause.isTypeOnly) continue;
    const names = new Set<string>();
    if (clause.name) names.add(clause.name.text);
    const nb = clause.namedBindings;
    if (nb && ts.isNamespaceImport(nb)) names.add(nb.name.text);
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) if (!el.isTypeOnly) names.add(el.name.text);
    }
    if (names.size === 0 && nb && ts.isNamedImports(nb) && nb.elements.length > 0) continue;
    const set = out.get(peer) ?? new Set<string>();
    for (const n of names) set.add(n);
    out.set(peer, set);
  }
  return out;
}

/** Tarjan SCCs; only components that are real cycles (size > 1 or a self-edge). */
function cycles(graph: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const on = new Set<string>();
  const res: string[][] = [];
  const visit = (v: string): void => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    on.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v) ?? 0, idx.get(w) ?? 0));
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string | undefined;
      do {
        w = stack.pop();
        if (w === undefined) break;
        on.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || graph.get(v)?.has(v)) res.push(comp.sort());
    }
  };
  for (const v of graph.keys()) if (!idx.has(v)) visit(v);
  return res;
}

/** Identifiers from `names` read by `file`'s code that runs while the module is evaluated. */
function topLevelReads(file: string, src: string, names: ReadonlySet<string>): string[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: string[] = [];
  const deferred = (n: ts.Node): boolean =>
    ts.isFunctionDeclaration(n) ||
    ts.isFunctionExpression(n) ||
    ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n) ||
    ts.isConstructorDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n) ||
    // instance (non-static) field initialisers run at construction, not class definition
    (ts.isPropertyDeclaration(n) &&
      !(ts.getCombinedModifierFlags(n) & ts.ModifierFlags.Static) &&
      ts.isClassLike(n.parent));
  const walk = (n: ts.Node): void => {
    if (deferred(n) || ts.isTypeNode(n) || ts.isImportDeclaration(n)) return;
    if (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
    // `export { x }` / `export { x } from` re-exports a live binding without reading it
    if (ts.isExportDeclaration(n)) return;
    if (ts.isIdentifier(n) && names.has(n.text)) {
      const p = n.parent;
      const isPropName =
        (ts.isPropertyAccessExpression(p) && p.name === n) ||
        (ts.isPropertyAssignment(p) && p.name === n) ||
        (ts.isBindingElement(p) && p.propertyName === n);
      if (!isPropName) {
        const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
        hits.push(`${file}:${line + 1} reads \`${n.text}\` at module evaluation`);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return hits;
}

/** Every top-level-evaluated read of a binding imported from a module on the same import cycle. */
function cyclicTopLevelReads(sources: Sources): string[] {
  const files = new Set(Object.keys(sources));
  const imports = new Map<string, Map<string, Set<string>>>();
  for (const f of files) imports.set(f, valueImports(f, sources[f] ?? "", files));
  const graph = new Map<string, Set<string>>();
  for (const [f, m] of imports) graph.set(f, new Set(m.keys()));
  const violations: string[] = [];
  for (const comp of cycles(graph)) {
    const members = new Set(comp);
    for (const f of comp) {
      const names = new Set<string>();
      for (const [peer, bindings] of imports.get(f) ?? []) {
        if (members.has(peer)) for (const b of bindings) names.add(b);
      }
      for (const hit of topLevelReads(f, sources[f] ?? "", names)) {
        violations.push(`${hit} (cycle: ${comp.join(" -> ")})`);
      }
    }
  }
  return violations;
}

test("no service-pass module reads a cyclic peer's binding at module evaluation (#1674)", () => {
  const sources: Record<string, string> = {};
  for (const name of SERVICE_PASS_MODULES) {
    sources[name] = readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
  }
  const violations = cyclicTopLevelReads(sources);
  assertEquals(
    violations,
    [],
    `top-level-evaluated circular imports among the extracted service modules — move the read into a function, or break the cycle by moving the shared value to a leaf module (e.g. serviceConfig.ts):\n${violations.join("\n")}`,
  );
});

test("the cycle guard flags a top-level read across a cycle and ignores deferred/type uses", () => {
  const bad = cyclicTopLevelReads({
    "a.ts": `import { B } from "./b.ts";\nexport const A = 1;\nexport const twice = B * 2;\n`,
    "b.ts": `import { A } from "./a.ts";\nexport const B = 3;\nexport function f() { return A; }\n`,
  });
  assertEquals(bad.length, 1);
  assert(bad[0]?.startsWith("a.ts:3 reads `B`"), bad[0]);

  const ok = cyclicTopLevelReads({
    "a.ts": `import { B } from "./b.ts";\nimport type { T } from "./b.ts";\nexport const A = 1;\nexport const g = () => B;\nlet x: T;\nexport class C { v = B; m() { return B; } }\n`,
    "b.ts": `import { A } from "./a.ts";\nexport const B = 3;\nexport type T = number;\nexport function f() { return A; }\n`,
  });
  assertEquals(ok, []);

  // No cycle → top-level reads are fine (ESM evaluates the dependency first).
  const acyclic = cyclicTopLevelReads({
    "a.ts": `import { B } from "./b.ts";\nexport const A = B + 1;\n`,
    "b.ts": `export const B = 3;\n`,
  });
  assertEquals(acyclic, []);
});
