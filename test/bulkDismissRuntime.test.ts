// #1153 — verifies the Overview bulk-select enhancement (pages/app.js, #1151) against the markup the
// PINNED @nanobpm/urban browser runtime actually renders, not hand-authored HTML. The real runtime
// source (RENDERER_JS) is booted in a linkedom document, renders pages/overview.page.json with stub
// datasource rows, and then the enhancement runs over that live DOM. It pins three contracts:
//   1. DOM selectors — section.pc-card / .pc-collapse-title / .pc-card-body / table.pc-grid > tbody /
//      .pc-cell-sub / the per-row "Dismiss" button — match what the runtime emits for every section;
//   2. asset URL — app.js is served beside the page (`./app.js`), so its acknowledge-bulk URL lands on
//      the same mount-relative `app/api/actions/` prefix as the runtime's per-row Dismiss POST;
//   3. refresh event — the `pc:refresh` the enhancement dispatches on `document` re-polls the grids.
// A runtime bump that changes any of these fails here instead of silently disabling the feature.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseHTML } from "linkedom";
import { BULK_DISMISS_PATH, BULK_SECTIONS, enhanceAll } from "../pages/app.js";

const URBAN = new URL("../node_modules/@nanobpm/urban/dist/runtime/core/modules/", import.meta.url);
const page = JSON.parse(readFileSync(new URL("../pages/overview.page.json", import.meta.url), "utf8"));

interface GridNode {
  type: string;
  props: {
    title: string;
    data: { table: string };
    columns: { subtitleField?: string }[];
    rowActions: { label: string; showWhenField?: string; action: { path: string } }[];
  };
}
const grids: GridNode[] = page.nodes.filter((n: GridNode) => n.type === "dataGrid");

/** Each grid's identity field (the subtitle the enhancement keys rows by) and dismiss route. */
function gridMeta(g: GridNode) {
  const keyField = g.props.columns[0].subtitleField;
  const dismiss = g.props.rowActions.find((a) => a.label === "Dismiss");
  assert.ok(keyField && dismiss?.showWhenField, `${g.props.title}: subtitle key + gated Dismiss`);
  return { keyField, dismiss };
}
function rowsFor(table: string): Record<string, unknown>[] {
  const g = grids.find((x) => x.props.data.table === table);
  if (!g) return [];
  const { keyField, dismiss } = gridMeta(g);
  const mk = (k: string, open: boolean) => ({ [keyField]: k, title: `T ${k}`, [dismiss.showWhenField ?? ""]: open ? 1 : null });
  return [mk(`${table}-done`, true), mk(`${table}-busy`, false)];
}

const mount = realpathSync(mkdtempSync(join(tmpdir(), "nwf-runtime-")));
const mountUrl = pathToFileURL(`${mount}/`);
const requests: { url: URL; init?: RequestInit }[] = [];
const saved = new Map<string, unknown>();
let runtime: { teardown(): void };
let doc: Document;

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle() {
  for (let i = 0; i < 5; i++) await tick();
}

before(async () => {
  const { RENDERER_JS } = await import(new URL("runtime.gen.js", URBAN).href);
  const { document, window } = parseHTML(
    '<!doctype html><html><body><main id="page" data-home="overview"></main></body></html>',
  );
  doc = document;
  const location = new URL("#/overview", mountUrl);
  Object.assign(window, { location, parent: window, matchMedia: () => ({ matches: false, addEventListener() {} }) });
  const globals: Record<string, unknown> = {
    document,
    window,
    location,
    CustomEvent: window.CustomEvent,
    HTMLElement: window.HTMLElement,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async (u: string | URL, init?: RequestInit) => {
      const url = new URL(String(u));
      requests.push({ url, init });
      if (url.pathname.endsWith("/app/pages/overview")) return Response.json(page);
      const m = url.pathname.match(/\/app\/data\/app\/([^/]+)$/);
      if (m && url.searchParams.has("count")) return Response.json({ count: 0 });
      if (m) return Response.json({ rows: rowsFor(m[1]) });
      return Response.json({ ok: true });
    },
  };
  for (const [k, v] of Object.entries(globals)) {
    saved.set(k, Reflect.get(globalThis, k));
    Reflect.set(globalThis, k, v);
  }
  // Served exactly as the pinned page template references it: `<mount>/app/runtime.<hash>.js`.
  mkdirSync(join(mount, "app"));
  const file = join(mount, "app", "runtime.js");
  writeFileSync(file, RENDERER_JS);
  runtime = await import(pathToFileURL(file).href);
  await settle();
});

after(() => {
  runtime?.teardown();
  for (const [k, v] of saved) Reflect.set(globalThis, k, v);
  rmSync(mount, { recursive: true, force: true });
});

test("#1153 the pinned page template serves app.js beside the page and the runtime under app/", async () => {
  const pages = readFileSync(new URL("pages.js", URBAN), "utf8");
  const { APP_ASSETS } = await import(new URL("pages.js", URBAN).href);
  assert.ok(APP_ASSETS.includes("app.js"));
  assert.match(pages, /<script type="module" src="\.\/app\.js"><\/script>/);
  assert.match(pages, /src="\.\$\{RUNTIME_JS_PATH\}"/);
  assert.match(pages, /RUNTIME_JS_PATH = `\/app\/runtime\./);
});

test("#1153 runtime markup: every bulk section is enhanced, keyed by its subtitle, Dismiss-gated", () => {
  assert.deepEqual(grids.map((g) => g.props.title).sort(), Object.keys(BULK_SECTIONS).sort());
  assert.equal(doc.querySelectorAll("section.pc-card table.pc-grid > tbody").length, grids.length);
  enhanceAll(doc);
  for (const g of grids) {
    const t = g.props.data.table;
    const section = [...doc.querySelectorAll("section.pc-card")].find(
      (s) => s.querySelector(".pc-collapse-title")?.textContent?.trim() === g.props.title,
    );
    assert.ok(section, `runtime rendered a titled section for ${g.props.title}`);
    assert.ok(section.querySelector(".pc-card-body .nwf-bulkbar"), `${g.props.title}: bulk bar mounted`);
    assert.ok(section.querySelector(`input[aria-label="Select ${t}-done"]`), `${g.props.title}: dismissable row selectable`);
    assert.equal(section.querySelector(`input[aria-label="Select ${t}-busy"]`), null, `${g.props.title}: busy row not selectable`);
  }
});

test("#1153 bulk POST hits the runtime's action prefix and its pc:refresh re-polls the real grids", async () => {
  const section = [...doc.querySelectorAll("section.pc-card")].find(
    (s) => s.querySelector(".pc-collapse-title")?.textContent?.trim() === "Active Epics",
  );
  assert.ok(section);
  // The runtime's own per-row Dismiss POST (via its confirm modal) gives the canonical action URL.
  const rowBtn = [...section.querySelectorAll("td.pc-row-actions button")].find((b) => b.textContent === "Dismiss");
  assert.ok(rowBtn);
  (rowBtn as HTMLButtonElement).click();
  await settle();
  const ok = [...doc.querySelectorAll(".pc-modal-actions button")].find((b) => b.textContent === "Confirm");
  assert.ok(ok, "runtime confirm modal");
  requests.length = 0;
  (ok as HTMLButtonElement).click();
  await settle();
  const rowPost = requests.find((r) => r.init?.method === "POST");
  assert.ok(rowPost, "runtime posted the per-row dismiss");
  const rowRel = rowPost.url.href.slice(mountUrl.href.length);
  assert.equal(rowRel, "app/api/actions/acknowledge-epic");

  // The enhancement resolves its route against app.js's own URL, which the template serves at
  // `<mount>/app.js` — so relative to app.js's directory it must share the runtime's prefix.
  assert.equal(BULK_DISMISS_PATH, rowRel.replace(/acknowledge-epic$/, "acknowledge-bulk"));

  enhanceAll(doc);
  const box = section.querySelector('input[aria-label="Select plan_read_model-done"]') as HTMLInputElement;
  box.checked = true;
  box.dispatchEvent(new (Reflect.get(doc.defaultView ?? {}, "Event"))("change"));
  const btn = section.querySelector(".nwf-bulk-dismiss") as HTMLButtonElement;
  btn.click();
  requests.length = 0;
  btn.click();
  await settle();
  const bulk = requests.find((r) => r.init?.method === "POST");
  assert.ok(bulk, "bulk dismiss posted");
  assert.ok(bulk.url.pathname.endsWith(`/${BULK_DISMISS_PATH}`));
  assert.deepEqual(JSON.parse(String(bulk.init?.body)), { kind: "epic", keys: ["plan_read_model-done"] });
  const repolled = new Set(requests.filter((r) => r.url.pathname.includes("/app/data/app/")).map((r) => r.url.pathname.split("/").pop()));
  for (const g of grids) assert.ok(repolled.has(g.props.data.table), `pc:refresh re-polled ${g.props.data.table}`);
  // The re-rendered tbody is re-enhanced (the MutationObserver path calls enhanceAll).
  enhanceAll(doc);
  assert.ok(section.querySelector('input[aria-label="Select plan_read_model-done"]'));
});
