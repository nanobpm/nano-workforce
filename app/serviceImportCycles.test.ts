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

/** Runtime imports (only whole-clause `import type` / `export type` excluded) of `file`, keyed by peer module. */
function valueImports(file: string, src: string, peers: ReadonlySet<string>): Map<string, Set<string>> {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = new Map<string, Set<string>>();
  for (const stmt of sf.statements) {
    // A value re-export (`export { X } from` / `export * from`) is an ESM dependency edge: the
    // peer is evaluated first, so it closes a cycle even though it binds no local name.
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      stmt.moduleSpecifier !== undefined &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const spec = stmt.moduleSpecifier.text;
      const peer = spec.startsWith("./") ? spec.slice(2) : "";
      // Only a whole-clause `export type` is erased: `export { type T } from` stays a runtime edge.
      if (peers.has(peer) && !out.has(peer)) out.set(peer, new Set());
      continue;
    }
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
    // All-inline-`type` specifiers (`import { type X } from`) bind no values, but Node's
    // strip-types keeps the import, so it is still a runtime edge (only `import type` is erased).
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

/** May `n` run while the module is evaluated? True for an IIFE (`(() => x)()`,
 *  `new (function () {})()`) AND for a function passed as an argument to a call/construction —
 *  `[1].map(() => B)`, `new Promise((r) => r(B))`, `arr.forEach(...)` invoke their callback
 *  synchronously. We cannot tell a synchronous callee from a deferring one statically, so this
 *  fails closed: any callback argument evaluated at module level counts as eagerly invoked. */
function immediatelyInvoked(n: ts.Node): boolean {
  let cur: ts.Node = n;
  // Erased TS wrappers (`as`, `satisfies`, `!`, `<T>x`) and parens are transparent at runtime.
  while (
    ts.isParenthesizedExpression(cur.parent) ||
    ts.isAsExpression(cur.parent) ||
    ts.isSatisfiesExpression(cur.parent) ||
    ts.isNonNullExpression(cur.parent) ||
    ts.isTypeAssertionExpression(cur.parent)
  ) {
    cur = cur.parent;
  }
  // `(() => B).call(null)` / `.apply(...)` invoke the function immediately.
  if (
    ts.isPropertyAccessExpression(cur.parent) &&
    cur.parent.expression === cur &&
    (cur.parent.name.text === "call" || cur.parent.name.text === "apply") &&
    ts.isCallExpression(cur.parent.parent) &&
    cur.parent.parent.expression === cur.parent
  ) {
    return true;
  }
  const p = cur.parent;
  if (!(ts.isCallExpression(p) || ts.isNewExpression(p))) return false;
  return p.expression === cur || (p.arguments ?? []).some((a) => a === cur);
}

/** The member name of a deferred declaration, when it has one (computed names run eagerly). */
function memberName(n: ts.Node): ts.Node | undefined {
  if (
    ts.isMethodDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n) ||
    ts.isPropertyDeclaration(n)
  ) {
    return n.name;
  }
  return undefined;
}

/** Is `id` a reference that resolves to one of the import declarations in `importDecls`? */
function readsImport(checker: ts.TypeChecker, id: ts.Identifier, importDecls: ReadonlySet<ts.Node>): boolean {
  // `{ B }` shorthand reads the value binding, not the property symbol.
  const sym = ts.isShorthandPropertyAssignment(id.parent)
    ? checker.getShorthandAssignmentValueSymbol(id.parent)
    : checker.getSymbolAtLocation(id);
  return (sym?.declarations ?? []).some((d) => importDecls.has(d));
}

/** Imported bindings (from `names`) read by `file`'s code that runs while the module is evaluated.
 *  References are resolved through the type checker, so a shadowing local or a property name that
 *  merely shares the text is not a read of the import. */
function topLevelReads(file: string, src: string, names: ReadonlySet<string>): string[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const host = ts.createCompilerHost({});
  const program = ts.createProgram({
    rootNames: [file],
    options: { noResolve: true, noLib: true, allowImportingTsExtensions: true, noEmit: true },
    host: { ...host, getSourceFile: (f) => (f === file ? sf : undefined), fileExists: (f) => f === file },
  });
  const checker = program.getTypeChecker();
  const progSf = program.getSourceFile(file) ?? sf;
  const importDecls = new Set<ts.Node>();
  for (const stmt of progSf.statements) {
    const clause = ts.isImportDeclaration(stmt) ? stmt.importClause : undefined;
    if (clause === undefined || clause.isTypeOnly) continue;
    if (clause.name && names.has(clause.name.text)) importDecls.add(clause);
    const nb = clause.namedBindings;
    if (nb && ts.isNamespaceImport(nb) && names.has(nb.name.text)) importDecls.add(nb);
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) if (!el.isTypeOnly && names.has(el.name.text)) importDecls.add(el);
    }
  }
  const hits: string[] = [];
  // A class expression constructed on the spot (`new (class { x = B })()`) runs its constructor
  // and instance field initialisers during module evaluation.
  const constructedNow = (cls: ts.Node): boolean => ts.isClassExpression(cls) && immediatelyInvoked(cls);
  const deferred = (n: ts.Node): boolean =>
    ((ts.isFunctionExpression(n) || ts.isArrowFunction(n)) && !immediatelyInvoked(n)) ||
    ts.isFunctionDeclaration(n) ||
    ts.isMethodDeclaration(n) ||
    (ts.isConstructorDeclaration(n) && !constructedNow(n.parent)) ||
    ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n) ||
    // instance (non-static) field initialisers run at construction, not class definition
    (ts.isPropertyDeclaration(n) &&
      !(ts.getCombinedModifierFlags(n) & ts.ModifierFlags.Static) &&
      ts.isClassLike(n.parent) &&
      !constructedNow(n.parent));
  // Code of same-file functions called during module evaluation (`function init() { return B }
  // export const A = init();`) runs eagerly too — the body AND its default-parameter expressions.
  // Likewise `new K()` of a same-file class (declared at top level or inside an eagerly walked
  // function body) runs its constructor and instance field initialisers. Each is followed once.
  const followed = new Set<ts.Node>();
  const fnParts = (f: ts.SignatureDeclaration & { body?: ts.Node }): ts.Node[] => {
    const parts: ts.Node[] = [];
    // The whole parameter, not just its top-level initializer: a destructuring pattern's nested
    // defaults (`{ x = B } = {}`, `[y = B]`) and computed keys (`{ [B]: z }`) run at the call too.
    parts.push(...f.parameters);
    if (f.body) parts.push(f.body);
    return parts;
  };
  const classParts = (cls: ts.ClassLikeDeclaration): ts.Node[] => {
    const parts: ts.Node[] = [];
    for (const m of cls.members) {
      if (ts.isConstructorDeclaration(m)) parts.push(...fnParts(m));
      else if (
        ts.isPropertyDeclaration(m) &&
        m.initializer &&
        !(ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static)
      ) {
        parts.push(m.initializer);
      }
    }
    return parts;
  };
  const localCallee = (call: ts.CallExpression | ts.NewExpression): ts.Node[] => {
    let e: ts.Expression = call.expression;
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
    if (!ts.isIdentifier(e)) return [];
    const isNew = ts.isNewExpression(call);
    for (const d of checker.getSymbolAtLocation(e)?.declarations ?? []) {
      if (d.getSourceFile() !== progSf) continue;
      if (ts.isFunctionDeclaration(d) && d.body) return fnParts(d);
      if (isNew && ts.isClassDeclaration(d)) return classParts(d);
      if (ts.isVariableDeclaration(d) && d.initializer) {
        const init = d.initializer;
        if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && init.body) return fnParts(init);
        if (isNew && ts.isClassExpression(init)) return classParts(init);
      }
    }
    return [];
  };
  const walk = (n: ts.Node): void => {
    // `declare …` is erased entirely by Node's type stripping.
    if (ts.canHaveModifiers(n) && ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return;
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      for (const part of localCallee(n)) {
        if (followed.has(part)) continue;
        followed.add(part);
        walk(part);
      }
    }
    // A class `extends X` heritage expression is a runtime read even though TS models it as a
    // type node (`ExpressionWithTypeArguments`); `implements` and interface heritage are types.
    const classExtends =
      ts.isExpressionWithTypeArguments(n) &&
      ts.isHeritageClause(n.parent) &&
      n.parent.token === ts.SyntaxKind.ExtendsKeyword &&
      ts.isClassLike(n.parent.parent);
    if ((ts.isTypeNode(n) && !classExtends) || ts.isImportDeclaration(n)) return;
    if (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
    // `export { x }` / `export { x } from` re-exports a live binding without reading it
    if (ts.isExportDeclaration(n)) return;
    if (deferred(n)) {
      // The body is deferred, but a computed member name (`[B]() {}`, `[B] = 0`) is evaluated
      // when the class/object literal is defined.
      const name = memberName(n);
      if (name !== undefined && ts.isComputedPropertyName(name)) walk(name);
      // Decorators (on the member and its parameters) also run at class definition.
      if (ts.canHaveDecorators(n)) for (const d of ts.getDecorators(n) ?? []) walk(d);
      if (ts.isFunctionLike(n)) {
        for (const p of n.parameters) for (const d of ts.getDecorators(p) ?? []) walk(d);
      }
      return;
    }
    if (ts.isIdentifier(n) && names.has(n.text) && readsImport(checker, n, importDecls)) {
      const { line } = progSf.getLineAndCharacterOfPosition(n.getStart(progSf));
      hits.push(`${file}:${line + 1} reads \`${n.text}\` at module evaluation`);
    }
    ts.forEachChild(n, walk);
  };
  walk(progSf);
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

const peerB = `import { A } from "./a.ts";\nexport const B = 3;\nexport function f() { return A; }\n`;
const reads = (a: string): string[] => cyclicTopLevelReads({ "a.ts": a, "b.ts": peerB });

test("the cycle guard follows value re-exports as dependency edges", () => {
  const bad = cyclicTopLevelReads({
    "a.ts": `import { B } from "./b.ts";\nexport const A = 1;\nexport const x = B + 1;\n`,
    "b.ts": `export { B } from "./c.ts";\n`,
    "c.ts": `import { A } from "./a.ts";\nexport const B = 3;\nexport function f() { return A; }\n`,
  });
  assertEquals(bad.length, 1);
  assert(bad[0]?.startsWith("a.ts:3 reads `B`"), bad[0]);
  const star = cyclicTopLevelReads({
    "a.ts": `import { B } from "./b.ts";\nexport const A = 1;\nexport const x = B + 1;\n`,
    "b.ts": `export * from "./c.ts";\n`,
    "c.ts": `import { A } from "./a.ts";\nexport const B = 3;\nexport function f() { return A; }\n`,
  });
  assertEquals(star.length, 1);
  // a type-only re-export is not an edge
  const typeOnly = cyclicTopLevelReads({
    "a.ts": `import { B } from "./b.ts";\nexport const A = 1;\nexport const x = B + 1;\n`,
    "b.ts": `export type { T } from "./c.ts";\nexport const B = 3;\n`,
    "c.ts": `import { A } from "./a.ts";\nexport type T = number;\nexport function f() { return A; }\n`,
  });
  assertEquals(typeOnly, []);
});

test("the cycle guard sees reads inside immediately invoked functions", () => {
  assertEquals(reads(`import { B } from "./b.ts";\nexport const A = (() => B)();\n`).length, 1);
  assertEquals(reads(`import { B } from "./b.ts";\nexport const A = (function () { return B; })();\n`).length, 1);
  // A callback argument may be invoked synchronously (`map`, `forEach`, `new Promise`): fail closed.
  assertEquals(reads(`import { B } from "./b.ts";\nexport const A = [1].map(() => B);\n`).length, 1);
  assertEquals(reads(`import { B } from "./b.ts";\n[1].forEach(function () { return B; });\n`).length, 1);
  assertEquals(reads(`import { B } from "./b.ts";\nexport const p = new Promise((r) => r(B));\n`).length, 1);
  // A function that is only stored (not passed to a call) stays deferred.
  assertEquals(reads(`import { B } from "./b.ts";\nexport const A = 1;\nexport const h = { run: () => B };\n`), []);
});

test("the cycle guard sees reads in computed member names", () => {
  assertEquals(reads(`import { B } from "./b.ts";\nexport const A = 1;\nclass C { [B]() { return 1; } }\n`).length, 1);
  assertEquals(reads(`import { B } from "./b.ts";\nexport const A = 1;\nclass C { [B] = 0; }\n`).length, 1);
  assertEquals(reads(`import { B } from "./b.ts";\nexport const A = 1;\nconst o = { get [B]() { return 1; } };\n`).length, 1);
});

test("the cycle guard ignores shadowing locals and property names sharing an import's name", () => {
  assertEquals(reads(`import { B } from "./b.ts";\nexport const A = 1;\nif (true) { const B = 0; console.log(B); }\n`), []);
  assertEquals(reads(`import { B } from "./b.ts";\nexport const A = 1;\nclass C { static B = 0; }\n`), []);
  assertEquals(reads(`import { B } from "./b.ts";\nexport const A = 1;\nconst o = { B: 1 };\n`), []);
  assertEquals(reads(`import { B } from "./b.ts";\nexport const A = 1;\nconst o = { B };\n`).length, 1);
});

test("an all-inline-type import is still a runtime cycle edge", () => {
  const bad = cyclicTopLevelReads({
    "a.ts": `import { B } from "./b.ts";\nexport const A = 1;\nexport const x = B + 1;\n`,
    "b.ts": `import { type T } from "./a.ts";\nexport const B = 3;\nlet t: T;\n`,
  });
  assertEquals(bad.length, 1);
  assert(bad[0]?.startsWith("a.ts:3 reads `B`"), bad[0]);
  const reexp = cyclicTopLevelReads({
    "a.ts": `import { B } from "./b.ts";\nexport const A = 1;\nexport const x = B + 1;\n`,
    "b.ts": `export { type T } from "./a.ts";\nexport const B = 3;\n`,
  });
  assertEquals(reexp.length, 1);
});

test("the cycle guard flags reads evaluated at class definition", () => {
  const pre = `import { B } from "./b.ts";\nexport const A = 1;\n`;
  assertEquals(reads(`${pre}class C { static x = B; }\n`).length, 1);
  assertEquals(reads(`${pre}class C { static { B; } }\n`).length, 1);
  assertEquals(reads(`${pre}class C extends B {}\n`).length, 1);
  assertEquals(reads(`${pre}class C { @B m() {} }\n`).length, 1);
  assertEquals(reads(`${pre}class C { @B p = 0; }\n`).length, 1);
});

test("the cycle guard follows eager calls through TS wrappers, .call/.apply and local functions", () => {
  const pre = `import { B } from "./b.ts";\n`;
  assertEquals(reads(`${pre}export const A = (() => B).call(null);\n`).length, 1);
  assertEquals(reads(`${pre}export const A = (() => B).apply(null, []);\n`).length, 1);
  assertEquals(reads(`${pre}export const A = ((() => B) as () => number)();\n`).length, 1);
  assertEquals(reads(`${pre}export const A = ((() => B) satisfies () => number)();\n`).length, 1);
  assertEquals(reads(`${pre}export const A = (() => B)!();\n`).length, 1);
  assertEquals(reads(`${pre}function init() { return B; }\nexport const A = init();\n`).length, 1);
  assertEquals(reads(`${pre}const init = () => B;\nexport const A = init();\n`).length, 1);
  // uncalled local functions stay deferred; recursion terminates
  assertEquals(reads(`${pre}export const A = 1;\nfunction later() { return B; }\n`), []);
  assertEquals(reads(`${pre}function r(): number { return r(); }\nexport const A = 1;\n`), []);
});

test("the cycle guard flags immediately constructed classes but not declared ones", () => {
  const pre = `import { B } from "./b.ts";\nexport const A = 1;\n`;
  assertEquals(reads(`${pre}new (class { value = B; })();\n`).length, 1);
  assertEquals(reads(`${pre}new (class { constructor() { B; } })();\n`).length, 1);
  assertEquals(reads(`${pre}const K = class { value = B; };\n`), []);
  assertEquals(reads(`${pre}declare class C { [B](): void; }\n`), []);
});

test("the cycle guard sees default parameters of eagerly called functions (#1773)", () => {
  const pre = `import { B } from "./b.ts";\n`;
  assertEquals(reads(`${pre}function init(x = B) { return x; }\nexport const A = init();\n`).length, 1);
  assertEquals(reads(`${pre}const init = (x = B) => x;\nexport const A = init();\n`).length, 1);
  assertEquals(reads(`${pre}export const A = ((x = B) => x)();\n`).length, 1);
  // destructured binding defaults and computed keys run at the call as well
  assertEquals(reads(`${pre}function init({ x = B } = {}) { return x; }\nexport const A = init();\n`).length, 1);
  assertEquals(reads(`${pre}const init = ([y = B] = []) => y;\nexport const A = init();\n`).length, 1);
  assertEquals(reads(`${pre}function init({ [B]: z } = {}) { return z; }\nexport const A = init();\n`).length, 1);
  assertEquals(reads(`${pre}class K { constructor({ x = B } = {}) {} }\nexport const A = new K();\n`).length, 1);
  // a destructured property merely named like the import is not a read
  assertEquals(reads(`${pre}function init({ B: y } = { B: 1 }) { return y; }\nexport const A = init();\n`), []);
  // an uncalled function's default parameter stays deferred
  assertEquals(reads(`${pre}export const A = 1;\nfunction later(x = B) { return x; }\n`), []);
});

test("the cycle guard sees initialisers of locally declared classes constructed eagerly (#1773)", () => {
  const pre = `import { B } from "./b.ts";\n`;
  assertEquals(reads(`${pre}class K { v = B; }\nexport const A = new K();\n`).length, 1);
  assertEquals(reads(`${pre}const K = class { constructor(x = B) {} };\nexport const A = new K();\n`).length, 1);
  assertEquals(
    reads(`${pre}function init() { class K { v = B; } return new K(); }\nexport const A = init();\n`).length,
    1,
  );
  assertEquals(
    reads(`${pre}function init() { class K { static s = B; } return K; }\nexport const A = init();\n`).length,
    1,
  );
  assertEquals(reads(`${pre}function init() { class K { constructor() { B; } } return new K(); }\nexport const A = init();\n`).length, 1);
  // declared but never constructed: instance initialisers stay deferred
  assertEquals(reads(`${pre}export const A = 1;\nclass K { v = B; }\nfunction make() { return new K(); }\n`), []);
});
