import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { MAX_SELECTED_TESTS, type Selection, selectTests } from "./select-tests.ts";

/** Select over an in-memory repo; a changed path absent from `repo` is a deletion. */
function select(repo: Record<string, string>, changed: string[], max?: number): Selection {
  return selectTests({ changed, files: Object.keys(repo), read: (f) => repo[f] ?? "", max });
}

test("a changed worker.ts selects its sibling and its real importers, not every test naming a worker.ts", () => {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" }).split("\n").filter((f) => f !== "" && existsSync(f));
  const { selected, skipped } = selectTests({ changed: ["workers/merge/worker.ts"], files, read: (f) => readFileSync(f, "utf8") });
  assert.deepEqual(skipped, []);
  assert.ok(selected.includes("workers/merge/worker.test.ts"));
  assert.ok(selected.length < 20, `selected ${selected.length}`);
  for (const t of selected) assert.match(readFileSync(t, "utf8"), /merge\/worker\.ts|"\.\/worker\.ts"|"merge"[^]*"worker\.ts"/, t);
});

test("TypeScript references resolve relative to the test", () => {
  const repo = {
    "workers/merge/worker.ts": "",
    "workers/merge/worker.test.ts": "",
    "workers/merge/extra.test.ts": 'import x from "./worker.ts";',
    "workers/other/worker.test.ts": 'import x from "./worker.ts";',
    "workers/other/cross.test.ts": 'await import("../merge/worker.ts?v=1");',
    "workers/other/premerge.test.ts": 'import x from "../pre-merge/worker.ts";',
    "app/url.test.ts": 'new URL("../workers/merge/worker.ts", import.meta.url)',
    "app/join.test.ts": 'join(ROOT, "workers", "merge", "worker.ts")',
    "app/path.test.ts": "readFileSync(`${root}/workers/merge/worker.ts`)",
    "app/suffix.test.ts": 'join(WORKERS, "merge/worker.ts")',
    "app/prose.test.ts": "// see worker.ts",
  };
  const expected = ["app/join.test.ts", "app/path.test.ts", "app/suffix.test.ts", "app/url.test.ts", "workers/merge/extra.test.ts", "workers/merge/worker.test.ts", "workers/other/cross.test.ts"];
  assert.deepEqual(select(repo, ["workers/merge/worker.ts"]).selected, expected);
  const { "workers/merge/worker.ts": _, ...deleted } = repo;
  assert.deepEqual(select(deleted, ["workers/merge/worker.ts"]).selected, expected);
});

test("a root file is matched by a resolving literal only", () => {
  const repo = {
    "main.ts": "",
    "app/a.test.ts": 'new URL("../main.ts", import.meta.url)',
    "app/b.test.ts": 'join(ROOT, "main.ts")',
    "app/c.test.ts": 'import "./main.ts"; // main.ts',
  };
  assert.deepEqual(select(repo, ["main.ts"]).selected, ["app/a.test.ts", "app/b.test.ts"]);
});

test("a shared base name on a directory constant selects the tests that also name the directory", () => {
  const sources = {
    "test/template.test.ts": "const DIR = `${ROOT}pages/graphs`; read(`${DIR}/mount.js`);",
    "test/join.test.ts": 'const DIR = join(ROOT, "pages", "graphs"); read(join(DIR, "mount.js"));',
    "test/nested-join.test.ts": 'const DIR = join(PAGES, "graphs"); read(join(DIR, "mount.js"));',
    "test/url.test.ts": 'const DIR = new URL("../pages/graphs/", import.meta.url); read(new URL("./mount.js", DIR));',
    "test/parent.test.ts": 'const PAGES = join(ROOT, "pages"); read(`${PAGES}/graphs/mount.js`);',
    "test/segment.test.ts": 'for (const p of ["graphs"]) read(`../pages/${p}/mount.js`);',
  };
  const repo = {
    "pages/graphs/mount.js": "",
    "pages/board/mount.js": "",
    ...sources,
    "test/board.test.ts": "const DIR = `${ROOT}pages/board`; read(`${DIR}/mount.js`);",
    "test/other-name.test.ts": "const DIR = `${ROOT}pages/graphs`; read(`${DIR}/staged.mount.js`);",
    "test/other-dir.test.ts": "const DIR = `${ROOT}pages/old-graphs`; read(`${DIR}/mount.js`);",
  };
  assert.deepEqual(select(repo, ["pages/graphs/mount.js"]).selected, Object.keys(sources).sort());
  assert.deepEqual(select(repo, ["pages/board/mount.js"]).selected, ["test/board.test.ts"]);
});

test("a root file on a root constant is selected", () => {
  const repo = {
    "main.ts": "",
    "app/a.test.ts": 'const ROOT = join(import.meta.dirname, ".."); read(`${ROOT}/main.ts`);',
    "app/deep/b.test.ts": 'const ROOT = resolve(import.meta.dirname, "..", ".."); read(`${ROOT}/main.ts`);',
    "app/deep/c.test.ts": 'const APP = resolve(import.meta.dirname, ".."); read(`${APP}/main.ts`);',
  };
  assert.deepEqual(select(repo, ["main.ts"]).selected, ["app/a.test.ts", "app/deep/b.test.ts"]);
});

test("the delivery-graphs tests are selected for the shared file names they load", () => {
  const files = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter((f) => f !== "" && existsSync(f));
  for (const name of ["mount.js", "embed.html", "standalone.html"]) {
    const { selected } = selectTests({ changed: [`pages/delivery-graphs/${name}`], files, read: (f) => readFileSync(f, "utf8") });
    assert.ok(selected.includes("test/delivery-graphs-import.test.ts"), name);
    assert.ok(selected.includes("test/delivery-graphs-embed.test.ts"), name);
  }
});

test("resources are matched by base name, unless several files share that name", () => {
  const repo = {
    "resources/prompts/plan.md": "",
    "db/migrations/001_a.sql": "",
    "docs/README.md": "",
    "skills/README.md": "",
    "app/migration-upgrade-smoke.test.ts": "",
    "app/load.test.ts": 'prompt("plan.md"); migrate("001_a.sql");',
    "app/readme.test.ts": 'read("README.md")',
    "app/docs.test.ts": 'read("docs/README.md")',
  };
  assert.deepEqual(select(repo, ["resources/prompts/plan.md"]).selected, ["app/load.test.ts"]);
  assert.deepEqual(select(repo, ["db/migrations/001_a.sql"]).selected, ["app/load.test.ts", "app/migration-upgrade-smoke.test.ts"]);
  assert.deepEqual(select(repo, ["docs/README.md"]).selected, ["app/docs.test.ts"]);
});

test("over the cap only the direct tests run and the rest is reported as skipped", () => {
  const repo: Record<string, string> = { "app/x.ts": "", "app/x.test.ts": 'import "./x.ts";', "app/changed.test.ts": "" };
  for (let i = 0; i < MAX_SELECTED_TESTS - 2; i++) repo[`app/i${i}.test.ts`] = 'import "./x.ts";';
  const changed = ["app/x.ts", "app/changed.test.ts"];
  const atCap = select(repo, changed);
  assert.equal(atCap.selected.length, MAX_SELECTED_TESTS);
  assert.deepEqual(atCap.skipped, []);
  repo["app/one-more.test.ts"] = 'import "./x.ts";';
  const over = select(repo, changed);
  assert.deepEqual(over.selected, ["app/changed.test.ts", "app/x.test.ts"]);
  assert.equal(over.skipped.length, MAX_SELECTED_TESTS - 1);
  assert.ok(over.skipped.includes("app/one-more.test.ts"));
});
