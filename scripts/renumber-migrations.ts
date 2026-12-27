// renumber-migrations — move this branch's own migration off a prefix the base already uses
// (issue #1909). Run it after merging/rebasing the base into a PR branch:
//
//   npm run renumber:migrations            # base ref defaults to origin/main
//   npm run renumber:migrations -- nano-base/main
//
// It lists db/migrations at the base ref and in the working tree, renames (`git mv`) each migration
// the branch adds whose prefix the base already uses to the next free prefix, and rewrites references
// to the old filename/stem in every tracked text file. Migrations already on the base are never
// touched. The planner lives in app/migrationRenumber.ts. Review and commit the result.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { planMigrationRenumber, rewriteMigrationReferences } from "../app/migrationRenumber.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = "db/migrations";

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function main(): void {
  const baseRef = process.argv[2] ?? "origin/main";
  const baseFiles = git(["ls-tree", "--name-only", `${baseRef}:${DIR}`])
    .split("\n")
    .filter((f) => f.endsWith(".sql"));
  const branchFiles = readdirSync(join(REPO_ROOT, DIR)).filter((f) => f.endsWith(".sql"));
  const renames = planMigrationRenumber(baseFiles, branchFiles);
  if (renames.length === 0) {
    console.log(`renumber-migrations: no migration of this branch collides with ${baseRef}.`);
    return;
  }
  for (const { from, to } of renames) {
    git(["mv", `${DIR}/${from}`, `${DIR}/${to}`]);
    console.log(`renumber-migrations: ${from} -> ${to}`);
  }
  const baseMigrations = new Set(baseFiles.map((f) => `${DIR}/${f}`));
  for (const path of git(["ls-files", "-z"]).split("\0").filter(Boolean)) {
    // A migration already on the base is immutable (issue #357): never rewrite its contents.
    if (baseMigrations.has(path)) continue;
    let text: string;
    try {
      text = readFileSync(join(REPO_ROOT, path), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const next = rewriteMigrationReferences(text, renames);
    if (next !== text) {
      writeFileSync(join(REPO_ROOT, path), next);
      console.log(`renumber-migrations: updated references in ${path}`);
    }
  }
  console.log("renumber-migrations: also check for references by bare number (e.g. `migrations/NNN`), then commit.");
}

if (import.meta.main) main();
