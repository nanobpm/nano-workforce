// Guard for issue #1271 (and the #279/#467 class): page assets must never fetch a ROOT-ABSOLUTE
// `/app/…` URL. The Studio console mounts the app under a prefix (`/console/app-view/<App>/…`), so a
// leading-slash path resolves against the console origin root and 404s. Page modules must anchor
// their endpoints to `import.meta.url` (e.g. `new URL("../app/api/…", import.meta.url).href`).
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const PAGES = join(ROOT, "pages");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

// A string literal (", ', or `) that STARTS with `/app/` — a prefix-unsafe fetch target.
const ROOT_ABSOLUTE_APP = /["'`]\/app\//;

/** Strip `//` line comments and block comments so prose mentioning `/app/api/…` isn't flagged. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

test("#1271: no page asset uses a root-absolute /app/ URL", () => {
  const files = walk(PAGES).filter((f) => /\.(js|html)$/.test(f));
  assert(files.length > 0, "expected page assets under pages/");
  const offenders = files.flatMap((f) =>
    stripComments(readFileSync(f, "utf8"))
      .split("\n")
      .filter((line) => ROOT_ABSOLUTE_APP.test(line))
      .map((line) => `${relative(ROOT, f)}: ${line.trim()}`),
  );
  assertEquals(
    offenders,
    [],
    "page assets must resolve app URLs relative to their module (import.meta.url), not the origin root",
  );
});

test("#1271: mountBoard with no reportUrl fetches under the app-view prefix", async () => {
  const src = readFileSync(join(PAGES, "board/mount.js"), "utf8");
  const moduleUrl = "http://studio-host:8080/console/app-view/Workforce/board/mount.js";
  // Load the module text as if served at the Studio app-view location.
  const patched = src.replaceAll("import.meta.url", JSON.stringify(moduleUrl));
  const mod = await import(`data:text/javascript,${encodeURIComponent(patched)}`);
  const fetched: string[] = [];
  const g = globalThis as Record<string, unknown>;
  const prevFetch = g.fetch;
  g.fetch = async (url: string) => {
    fetched.push(String(url));
    return { ok: false, status: 503, json: async () => ({}) };
  };
  try {
    const host = { nodeType: 1, innerHTML: "" };
    const stop = mod.mountBoard(host, {});
    await new Promise((r) => setTimeout(r, 10));
    stop();
  } finally {
    g.fetch = prevFetch;
  }
  assertEquals(fetched[0], "http://studio-host:8080/console/app-view/Workforce/app/api/agentic/registry");
});
