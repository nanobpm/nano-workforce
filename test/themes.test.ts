// #840 — selectable themes: `pages/app.js` (theme registry + picker) and `pages/app.css` (the rules),
// shipped by urban's app-asset convention (nano-ide#578).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Comments stripped: rules only (the header comment describes the attribute generically).
const css = readFileSync("pages/app.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

async function themes() {
  return await import("../pages/app.js");
}

test("the theme registry offers classic (default), soft, cartoon and slate", async () => {
  const { THEMES, DEFAULT_THEME } = await themes();
  assert.deepEqual(
    THEMES.map((t: { id: string }) => t.id),
    ["classic", "soft", "cartoon", "slate"],
  );
  assert.equal(DEFAULT_THEME, "classic");
});

/** Declarations of the first rule with exactly this selector, whitespace-normalised. */
function declarations(source: string, selector: string): string {
  const rule = [...source.matchAll(/([^{};]+)\{([^{}]*)\}/g)].find((m) =>
    m[1].split(",").some((s) => s.trim() === selector),
  );
  assert.ok(rule, `no rule for ${selector}`);
  return rule[2].replace(/\s+/g, " ").trim();
}

const OS_SCHEME = /@media \(prefers-color-scheme: (light|dark)\) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g;

test("no theme pins one palette when data-appearance is unset (standalone pages follow the OS)", () => {
  assert.doesNotMatch(
    css.replace(OS_SCHEME, ""),
    /:not\(\[data-appearance\]\)/,
    "a no-attribute fallback must sit in a prefers-color-scheme query",
  );
});

test("Slate resolves every token from the active colour scheme: the OS's, unless data-appearance is set", () => {
  const slate = ':root[data-nwf-theme="slate"]';
  const palette = declarations(css, slate);
  assert.match(palette, /color-scheme: light dark;/);
  for (const token of ["app", "panel", "text", "accent", "on-accent"]) {
    assert.ok(palette.includes(`--nano-${token}:`), token);
  }
  for (const m of palette.matchAll(/(--nano-[a-z0-9-]+):\s*([^;]+);/g)) {
    assert.match(m[2], /^light-dark\(#[0-9a-f]{6}, #[0-9a-f]{6}\) !important$/, m[1]);
  }
  for (const mode of ["light", "dark"]) {
    assert.equal(declarations(css, `${slate}[data-appearance="${mode}"]`), `color-scheme: ${mode};`);
  }
});

test("Soft's OS-scheme fallback matches its explicit data-appearance rules", () => {
  const soft = ':root[data-nwf-theme="soft"]';
  const byScheme = new Map([...css.matchAll(OS_SCHEME)].map((m) => [m[1], m[2]]));
  const explicit = css.replace(OS_SCHEME, "");
  for (const mode of ["light", "dark"]) {
    assert.equal(
      declarations(byScheme.get(mode) ?? "", `${soft}:not([data-appearance])`),
      declarations(explicit, `${soft}[data-appearance="${mode}"]`),
      mode,
    );
  }
});

test("#840: every non-default theme in the registry has rules in app.css (no phantom theme)", async () => {
  const { THEMES, DEFAULT_THEME } = await themes();
  for (const t of THEMES) {
    if (t.id === DEFAULT_THEME) continue;
    assert.ok(css.includes(`[data-nwf-theme="${t.id}"]`), `app.css has no rules for theme "${t.id}"`);
  }
});

test("#840: app.css only styles themes the registry knows (no orphan rules)", async () => {
  const { THEMES } = await themes();
  const known = new Set(THEMES.map((t: { id: string }) => t.id));
  for (const m of css.matchAll(/data-nwf-theme="([^"]+)"/g)) {
    assert.ok(known.has(m[1]), `app.css styles unknown theme "${m[1]}"`);
  }
});

test("#840: theme token overrides are !important so they survive the console's inline :root tokens", () => {
  for (const decl of css.matchAll(/(--nano-[a-z0-9-]+):\s*([^;]+);/g)) {
    assert.match(decl[2], /!important\s*$/, `${decl[1]} override must be !important`);
  }
});

test("#840: resolveTheme falls back to the default for unknown/blank values", async () => {
  const { resolveTheme } = await themes();
  assert.equal(resolveTheme("cartoon"), "cartoon");
  assert.equal(resolveTheme("soft"), "soft");
  assert.equal(resolveTheme("nope"), "classic");
  assert.equal(resolveTheme(null), "classic");
});

test("#840: applyTheme stamps <html data-nwf-theme> and loads the theme's font once", async () => {
  const { applyTheme } = await themes();
  const appended: Array<{ id: string; href: string }> = [];
  const byId = new Map<string, unknown>();
  const doc = {
    documentElement: { dataset: {} as Record<string, string> },
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: () => ({ id: "", rel: "", href: "" }),
    head: {
      appendChild: (n: { id: string; href: string }) => {
        appended.push(n);
        byId.set(n.id, n);
      },
    },
  };
  assert.equal(applyTheme(doc, "cartoon"), "cartoon");
  assert.equal(doc.documentElement.dataset.nwfTheme, "cartoon");
  applyTheme(doc, "cartoon");
  assert.equal(appended.length, 1, "font link is added once");
  assert.match(appended[0].href, /Fredoka/);
  assert.equal(applyTheme(doc, "bogus"), "classic");
  assert.equal(doc.documentElement.dataset.nwfTheme, "classic");
});
