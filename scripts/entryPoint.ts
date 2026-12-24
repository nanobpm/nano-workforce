import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * True when the module whose `import.meta` is passed is the process entry point.
 * Prefers `import.meta.main` (Node >= 22.18); on older Node it compares against
 * `process.argv[1]`, accepting either its literal path or its real path: Node
 * loads the main module by its real path by default, but keeps the symlink path
 * under `--preserve-symlinks-main` (flag or NODE_OPTIONS), so both must match.
 */
export function isEntryPoint(meta: { readonly url: string; readonly main?: boolean }, argv1: string | undefined = process.argv[1]): boolean {
  const main = meta.main;
  if (typeof main === "boolean") return main;
  if (!argv1) return false;
  if (meta.url === pathToFileURL(argv1).href) return true;
  try {
    return meta.url === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false; // Unresolvable argv path and no literal match.
  }
}
