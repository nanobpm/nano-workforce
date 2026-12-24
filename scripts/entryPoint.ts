import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * True when the module whose `import.meta` is passed is the process entry point.
 * Prefers `import.meta.main` (Node >= 22.18); on older Node it compares against
 * `process.argv[1]` resolved through symlinks, because Node loads the main module
 * by its real path, so a raw argv path launched via a symlink never matches.
 */
export function isEntryPoint(meta: { readonly url: string; readonly main?: boolean }, argv1: string | undefined = process.argv[1]): boolean {
  const main = meta.main;
  if (typeof main === "boolean") return main;
  if (!argv1) return false;
  let path = argv1;
  try {
    path = realpathSync(argv1);
  } catch {
    // Unresolvable argv path: fall back to the literal path.
  }
  return meta.url === pathToFileURL(path).href;
}
