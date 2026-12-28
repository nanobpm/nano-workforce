/**
 * The unit tests `scripts/check.sh` runs for a change (issue #2066). Reads the changed repo-relative
 * paths (deletions included) on stdin, one per line, and prints the selected test files, one per line.
 *
 *   direct      a changed test itself, a changed file's sibling `<x>.test.ts`, and the migration smoke
 *               test for a migration (migrations are discovered by directory scan, never by name);
 *   references  tests that name the changed file: by a path literal that RESOLVES to it (an import
 *               specifier, `new URL("./x.ts", …)`, `join(root, "app", "x.ts")`) or by its repo-relative
 *               path. A bare base name counts only for a non-TypeScript file that is loaded by name (a
 *               BPMN model, prompt, migration, page) and only when that name is unique in the repo:
 *               `worker.ts` names dozens of files, so it says nothing about which one a test uses,
 *               unless the test also names that file's directory (`${DIR}/mount.js`).
 *
 * A selection above {@link MAX_SELECTED_TESTS} keeps only the direct tests and leaves the rest to CI,
 * because a stop gate that times out protects nothing.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { isEntryPoint } from "./entryPoint.ts";

export const MAX_SELECTED_TESTS = 40;
const MIGRATION_SMOKE_TEST = "app/migration-upgrade-smoke.test.ts";

export interface SelectionInput {
  /** Changed repo-relative paths; a deleted file is listed too. */
  changed: readonly string[];
  /** Every file of the repo (tracked or untracked-but-not-ignored) that exists on disk. */
  files: readonly string[];
  read: (file: string) => string;
  max?: number;
}

export interface Selection {
  selected: string[];
  /** Referencing tests left to CI because the selection was over the cap. */
  skipped: string[];
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The part of a path literal that is static up to its end: `${DIR}/x.ts` and `./x.ts` give `x.ts`. */
const staticTail = (spec: string): string => spec.replace(/^.*\}/, "").replace(/^(?:\.{0,2}\/)+/, "");
const isPathSuffix = (path: string, suffix: string): boolean => path === suffix || path.endsWith(`/${suffix}`);

/** A predicate: does the test `testFile`, with source `source`, name the changed file? */
function referenceMatcher(changed: string, byName: boolean, existing: ReadonlySet<string>): (testFile: string, source: string) => boolean {
  const name = posix.basename(changed);
  const changedDir = posix.dirname(changed);
  const literal = new RegExp(`(?<=["'\`])[^"'\`\\n]*${escapeRegExp(name)}(?=["'\`?#])`, "g");
  // A literal that may name the changed file's directory (for a root file: `..`, `../..`, `../`).
  const dirEnd = changedDir === "." ? "\\.\\." : escapeRegExp(posix.basename(changedDir));
  const dirLiteral = new RegExp(`(?<=["'\`])[^"'\`\\n]*${dirEnd}/?(?=["'\`])`, "g");
  // A root file's path IS its base name, so only a resolving literal identifies it.
  const path = changed.includes("/") ? new RegExp(`(?<![\\w.-])${escapeRegExp(changed)}(?![\\w-])`) : null;
  return (testFile, source) => {
    if (!source.includes(name)) return false;
    if (byName) return true;
    // A literal is relative to the test (`./x.ts`), to the repo root (`app/x.ts`), or to a
    // directory constant (`join(PAGES, "board/mount.js")`, a suffix with its directory), and
    // `join(root, "app", "x.ts")` spells the path as adjacent literals.
    const texts = [source, source.replace(/(["'`])\s*,\s*(["'`])/g, "/")];
    if (path !== null && texts.some((text) => path.test(text))) return true;
    const dir = posix.dirname(testFile);
    const specs = texts.flatMap((text) => text.match(literal) ?? []);
    if (
      specs.some((spec) => {
        const tail = staticTail(spec);
        return posix.join(dir, spec) === changed || spec === changed || (!spec.startsWith(".") && tail.includes("/") && isPathSuffix(changed, tail));
      })
    )
      return true;
    // The name alone, on a base this matcher can't resolve (`${DIR}/mount.js`, `join(DIR, "mount.js")`,
    // `new URL("./mount.js", DIR)`), counts when the test also names the changed file's directory.
    return (
      specs.some((spec) => staticTail(spec) === name && !(spec.startsWith(".") && existing.has(posix.join(dir, spec)))) &&
      texts.some((text) =>
        (text.match(dirLiteral) ?? []).some((spec) => {
          const tail = staticTail(spec).replace(/\/$/, "");
          return posix.join(dir, spec, ".").replace(/(?<=.)\/$/, "") === changedDir || (tail !== "" && isPathSuffix(changedDir, tail));
        }),
      )
    );
  };
}

export function selectTests({ changed, files, read, max = MAX_SELECTED_TESTS }: SelectionInput): Selection {
  const existing = new Set(files);
  const tests = files.filter((f) => f.endsWith(".test.ts"));
  const sources = new Map(tests.map((t) => [t, read(t)]));
  const direct = new Set<string>();
  const references = new Set<string>();
  for (const file of changed) {
    if (file.startsWith("node_modules/") || file.startsWith("nano-generated/")) continue;
    const isTs = file.endsWith(".ts");
    const own = file.endsWith(".test.ts") ? file : isTs ? file.replace(/\.ts$/, ".test.ts") : null;
    if (own !== null && existing.has(own)) direct.add(own);
    if (file.startsWith("db/migrations/") && existing.has(MIGRATION_SMOKE_TEST)) direct.add(MIGRATION_SMOKE_TEST);
    const name = posix.basename(file);
    const byName = !isTs && !files.some((f) => f !== file && posix.basename(f) === name);
    const matches = referenceMatcher(file, byName, existing);
    for (const [test, source] of sources) if (matches(test, source)) references.add(test);
  }
  const all = [...new Set([...direct, ...references])].sort();
  if (all.length <= max) return { selected: all, skipped: [] };
  return { selected: [...direct].sort(), skipped: all.filter((t) => !direct.has(t)) };
}

if (isEntryPoint(import.meta)) {
  const changed = readFileSync(0, "utf8").split("\n").filter(Boolean);
  const listing = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = [...new Set(listing.split("\0"))].filter((f) => f !== "" && existsSync(f));
  const { selected, skipped } = selectTests({ changed, files, read: (f) => readFileSync(f, "utf8") });
  if (skipped.length > 0) {
    process.stderr.write(
      `check.sh: ${selected.length + skipped.length} affected tests is over the cap of ${MAX_SELECTED_TESTS}; running the ${selected.length} direct ones and leaving ${skipped.length} to CI:\n${skipped.map((t) => `  skipped ${t}\n`).join("")}`,
    );
  }
  process.stdout.write(selected.map((t) => `${t}\n`).join(""));
}
