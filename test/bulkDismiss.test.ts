// #1151 — Overview status filter (native dataGrid `tabs`) + multi-select "Dismiss selected".
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ACK_KINDS } from "../app/ackSurfaces.ts";

type Filter = { field: string; in?: unknown[]; eq?: unknown };
type Grid = {
  title?: string;
  data?: { filter?: Filter[] };
  tabs?: { label: string; filter: Filter[] }[];
  rowActions?: { label: string; showWhenField?: string; action: { path: string } }[];
};
const page = JSON.parse(readFileSync("pages/overview.page.json", "utf8"));
function grids(node: unknown, out: Grid[] = []): Grid[] {
  if (Array.isArray(node)) for (const n of node) grids(n, out);
  else if (node && typeof node === "object") {
    if (Reflect.get(node, "type") === "dataGrid") out.push(Reflect.get(node, "props"));
    for (const v of Object.values(node)) grids(v, out);
  }
  return out;
}
const PER_ROW_PATH: Record<string, string> = {
  pr: "/app/api/actions/acknowledge-pr",
  epic: "/app/api/actions/acknowledge-epic",
  feature: "/app/api/actions/acknowledge-done",
  deliveryGraph: "/app/api/actions/acknowledge-delivery-graph",
};
const app = async () => await import("../pages/app.js");

test("#1151: every bulk section is an overview grid whose per-row Dismiss door matches its bulk kind", async () => {
  const { BULK_SECTIONS, DISMISS_LABEL } = await app();
  const byTitle = new Map(grids(page).map((g) => [g.title, g]));
  assert.deepEqual(Object.values(BULK_SECTIONS).sort(), [...ACK_KINDS].sort());
  for (const [title, kind] of Object.entries(BULK_SECTIONS)) {
    const g = byTitle.get(title);
    assert.ok(g, `no overview grid titled ${title}`);
    const dismiss = g.rowActions?.find((a) => a.label === DISMISS_LABEL);
    assert.ok(dismiss, `${title} has no per-row ${DISMISS_LABEL}`);
    assert.equal(dismiss.showWhenField, "ack_open");
    assert.equal(dismiss.action.path, PER_ROW_PATH[String(kind)]);
  }
});

test("#1151: each bulk section has a status filter whose tabs all keep the section's base filter", async () => {
  const { BULK_SECTIONS } = await app();
  for (const g of grids(page).filter((x) => x.title && Object.hasOwn(BULK_SECTIONS, x.title))) {
    assert.ok(g.tabs && g.tabs.length >= 2, `${g.title} has no status filter tabs`);
    assert.equal(g.tabs[0].label, "All");
    assert.deepEqual(g.tabs[0].filter, g.data?.filter);
    for (const t of g.tabs) {
      for (const base of g.data?.filter ?? []) assert.ok(t.filter.some((f) => JSON.stringify(f) === JSON.stringify(base)), `${g.title}/${t.label} drops the base filter`);
      assert.ok(t.label === "All" || t.filter.some((f) => f.field === "status" || f.field === "ack_open"), `${g.title}/${t.label} filters nothing`);
    }
  }
});

test("#1151: select-all toggles the visible (filtered) keys and selection prunes to what's visible", async () => {
  const { toggleAll, pruneSelection, bulkRequest } = await app();
  const sel = new Set<string>(["hidden"]);
  toggleAll(sel, ["a", "b"]);
  assert.deepEqual([...sel].sort(), ["a", "b", "hidden"]);
  pruneSelection(sel, ["a", "b"]);
  assert.deepEqual([...sel].sort(), ["a", "b"]);
  assert.deepEqual(bulkRequest("pr", sel), { kind: "pr", keys: ["a", "b"] });
  toggleAll(sel, ["a", "b"]);
  assert.equal(sel.size, 0);
  toggleAll(sel, []);
  assert.equal(sel.size, 0);
});

test("selectionSig is order-independent and changes with the selection (confirm survives observer re-syncs)", async () => {
  const { selectionSig } = await app();
  assert.equal(selectionSig(new Set(["b", "a"])), selectionSig(new Set(["a", "b"])));
  assert.notEqual(selectionSig(new Set(["a"])), selectionSig(new Set(["a", "b"])));
});

test("the hidden bulk bar is not shown: a [hidden] rule overrides its display:flex", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../pages/app.css", import.meta.url), "utf8");
  assert.match(css, /\.nwf-bulkbar\[hidden\]\s*\{\s*display:\s*none/);
});

test("a dismissal success removes only the submitted keys, not ones selected mid-request", async () => {
  const { readFile } = await import("node:fs/promises");
  const js = await readFile(new URL("../pages/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(js, /selected\.clear\(\)/);
});
