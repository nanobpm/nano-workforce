// Publish the lock and gate fresh dependency resolution (issue #2009).
//
// npm never packs `package-lock.json`, so a consumer (or the console's upgrade overlay) that installs
// from the pack resolves the declared ranges from scratch. Two guards:
//
//   --write-shrinkwrap   (prepack)  copy package-lock.json → npm-shrinkwrap.json, which npm DOES pack;
//   --clean-shrinkwrap   (postpack) remove that generated copy again (it is never committed);
//   --check              (CI)       the declared ranges resolve WITHOUT the lock, and the packed tarball
//                                   carries an npm-shrinkwrap.json byte-identical to package-lock.json.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "./entryPoint.ts";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCK = "package-lock.json";
const SHRINKWRAP = "npm-shrinkwrap.json";

// An extracted pack carries npm-shrinkwrap.json but no package-lock.json: there the shrinkwrap IS the
// authoritative lock, so prepack reuses it and postpack must keep it.
export function writeShrinkwrap(root = REPO_ROOT): void {
  if (!existsSync(join(root, LOCK))) return;
  copyFileSync(join(root, LOCK), join(root, SHRINKWRAP));
}

export function cleanShrinkwrap(root = REPO_ROOT): void {
  if (!existsSync(join(root, LOCK))) return;
  rmSync(join(root, SHRINKWRAP), { force: true });
}

function npm(args: string[], cwd: string): string {
  return execFileSync("npm", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Resolve the declared ranges from scratch (no lock) in a temp copy; returns a problem or null. */
export function freshResolutionProblem(root = REPO_ROOT): string | null {
  const dir = mkdtempSync(join(tmpdir(), "nwf-fresh-resolve-"));
  try {
    copyFileSync(join(root, "package.json"), join(dir, "package.json"));
    if (existsSync(join(root, ".npmrc"))) copyFileSync(join(root, ".npmrc"), join(dir, ".npmrc"));
    // `allow-remote=all`: the root `.npmrc` admits only root remote tarballs, but the `$bpmn-auto-layout`
    // override also reaches it transitively, which a lock-less resolve treats as a non-root remote.
    npm(["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--allow-remote=all"], dir);
    return null;
  } catch (err) {
    const stderr = err instanceof Error && "stderr" in err ? String(err.stderr) : "";
    return `declared dependency ranges do not resolve without the lock:\n${stderr || String(err)}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface PackEntry {
  filename: string;
  files: { path: string }[];
}

function isPackEntry(v: unknown): v is PackEntry {
  if (typeof v !== "object" || v === null) return false;
  if (!("filename" in v) || typeof v.filename !== "string") return false;
  return "files" in v && Array.isArray(v.files);
}

/**
 * The single packed entry of an `npm pack --json` output, or null for an unknown shape. npm <= 11 prints
 * an array; npm 12 prints an object keyed by package name.
 */
export function packEntry(out: unknown): PackEntry | null {
  if (typeof out !== "object" || out === null) return null;
  const entry: unknown = Object.values(out)[0];
  return isPackEntry(entry) ? entry : null;
}

/** Pack the project and verify the tarball ships a shrinkwrap identical to the lock. */
export function packShrinkwrapProblem(root = REPO_ROOT): string | null {
  const dir = mkdtempSync(join(tmpdir(), "nwf-pack-"));
  try {
    const entry = packEntry(JSON.parse(npm(["pack", "--json", "--pack-destination", dir], root)));
    if (!entry) return "npm pack --json returned an unexpected shape";
    if (!entry.files.some((f) => f.path === SHRINKWRAP)) return `the packed tarball does not list ${SHRINKWRAP}`;
    execFileSync("tar", ["-xzf", join(dir, entry.filename), "-C", dir, `package/${SHRINKWRAP}`]);
    const packed = readFileSync(join(dir, "package", SHRINKWRAP), "utf8");
    if (packed !== readFileSync(join(root, LOCK), "utf8")) return `the packed ${SHRINKWRAP} does not match ${LOCK}`;
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (isEntryPoint(import.meta)) {
  const mode = process.argv[2];
  if (mode === "--write-shrinkwrap") writeShrinkwrap();
  else if (mode === "--clean-shrinkwrap") cleanShrinkwrap();
  else if (mode === "--check") {
    const problems = [freshResolutionProblem(), packShrinkwrapProblem()].filter((p): p is string => p !== null);
    for (const p of problems) console.error(`✗ ${p}`);
    if (problems.length) process.exit(1);
    console.log(`✓ declared ranges resolve without the lock; the pack ships ${SHRINKWRAP} matching ${LOCK}`);
  } else {
    console.error("usage: pack-deps.ts --write-shrinkwrap | --clean-shrinkwrap | --check");
    process.exit(2);
  }
}
